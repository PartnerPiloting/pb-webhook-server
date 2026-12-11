/**
 * Wingguy mail MCP tools — the CLEAN-LINK DRAFT DOOR.
 *
 * WHY: composing a Gmail draft through Google's hosted Gmail MCP connector rewrites every hyperlink
 * into a `google.com/url?q=...` redirect at compose time (baked into the stored message), so the
 * coach has to hand-fix every link and recipients hit a "you are leaving Google" interstitial.
 * Creating the draft through the coach's own Nylas grant writes the HTML straight to the provider's
 * API (Gmail/Outlook), which does NOT rewrite links — so hyperlinks land exactly as written.
 *
 * ALSO THE THREADED-REPLY DOOR (added 2026-07-16): pass reply_to_message_id and the draft files into
 * the existing conversation (Nylas sets In-Reply-To/References). Before this, a threaded reply forced
 * a fallback to the Gmail connector — which dragged the link-mangling back in; wingguy_find_message
 * is the in-house lookup that supplies the message id, so the whole reply flow stays inside Nylas.
 *
 * ALSO THE ASSET-USAGE GATE (added 2026-07-16): the asset-usage-gates rules say "never send the same
 * asset twice without checking" — unenforceable while Wingguy was write-only for email. Rather than
 * read mailboxes, the door records what IT sent: create_draft detects the tenant's asset-library
 * links in the body ({{asset:key}} tokens resolve to the stored URL; literal library URLs are
 * recognised too), REFUSES a repeat to the same lead unless resend_ok, and writes wingguy_asset_ledger
 * rows on success. wingguy_lead_history reads the ledger back. wingguy_lead_replied_since answers the
 * one narrow inbound question ("did they reply?") via a typed Nylas messages filter — provider-
 * independent, no generic mailbox search, no search_query_native.
 *
 * ALSO THE PERSON-SCOPED READ (added 2026-07-16, same session): wingguy_lead_correspondence (both
 * directions with one person, via Nylas any_email) + wingguy_read_message (one full body, rendered
 * to text). The line held deliberately: person-scoped typed filters only — whole-mailbox keyword
 * search stays OUT (per-provider semantics diverge and the blast radius isn't worth it).
 *
 * Multi-tenant by construction: the draft is created in the coach's OWN mailbox via their Nylas grant
 * (services/mailProvider.js), the same per-tenant model calendarProvider/wingguyCalendar use. Step-1
 * auth posture: tenant hard-wired to the coach client behind the existing connector token (matches
 * wingguyBookingMcp).
 *
 * One definition, BOTH transports (same pattern as wingguyBookingMcp / wingguyRulesMcp):
 *   - the SDK server (services/mcpRecallServer.js → /mcp2/:token, claude.ai)
 *   - the legacy hand-rolled endpoint (routes/recallWebhookRoutes.js → /mcp/:token, Claude Code)
 */

const { z } = require('zod');
const mailProvider = require('./mailProvider');
const { houseDashes } = require('../utils/houseDashes');
const { senderIsLead } = require('../utils/linkedInSender');
// NOTE: clientService is required LAZILY inside the executor — its Airtable config crashes at module
// load when env vars are absent (local test runs), same reason as wingguyBookingMcp.

const TENANT = (process.env.RECALL_COACH_CLIENT_ID || 'Guy-Wilson').trim();

// ---------------------------------------------------------------------------
// Pure core (unit-tested directly)
// ---------------------------------------------------------------------------

// A library URL counts as "in the body" only where it appears as a whole link, not as a prefix of
// a longer one. Without the boundary check, an asset at .../benefits-page-v1/ matches inside
// .../benefits-page-v1/pricing and both keys get logged off one send.
function bodyCarriesUrl(body, url) {
  const u = String(url || '').trim();
  if (!u) return false;
  const esc = u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Followed by a URL terminator (quote, whitespace, <, >) or end-of-string — never by more path.
  return new RegExp(`${esc}(?=["'\\s<>]|$)`).test(body);
}

/**
 * Detect which asset-library entries a draft body carries, and resolve {{asset:key}} tokens
 * to their stored URLs (URLs go out EXACTLY as stored — same contract as the rules renderer).
 *
 * TWO KEYS CAN SHARE ONE URL (e.g. signup_link and cost_benefit_page both pointing at the
 * benefits page for different purposes). The ledger's unit is the ASSET KEY, not the URL, so the
 * literal-URL scan runs over the ORIGINAL body — scanning the resolved body would let a token's
 * own expansion match its URL twin, silently burning that twin's usage gate off one send
 * (observed live 2026-07-17: drafting cost_benefit_page logged signup_link too).
 *
 * @param {string} html       the draft body
 * @param {Array}  assetRows  [{asset_key, url, status}] — the tenant's library (getAssets rows)
 * @returns {{html:string, assetKeys:string[], unresolved:string[]}}
 */
function detectAssets(html, assetRows = []) {
  const byKey = new Map();
  for (const a of assetRows) byKey.set(a.asset_key, a);
  const found = new Set();
  const unresolved = [];
  const original = String(html || '');
  const resolved = original.replace(/\{\{\s*asset:([a-zA-Z0-9_.-]+)\s*\}\}/g, (whole, key) => {
    const a = byKey.get(key);
    if (a && a.url && a.status !== 'retired') { found.add(key); return a.url; }
    unresolved.push(key);
    return whole;
  });
  // Literal URLs: an active library link pasted straight into the body still counts as that asset.
  // Scanned against the ORIGINAL body — see the URL-twin note above.
  for (const a of assetRows) {
    if (!a.url || a.status === 'retired' || found.has(a.asset_key)) continue;
    if (bodyCarriesUrl(original, a.url)) found.add(a.asset_key);
  }
  return { html: resolved, assetKeys: [...found], unresolved: [...new Set(unresolved)] };
}

/**
 * Retired assets are DEAD LINKS, and this is what makes retiring one mean something.
 *
 * Retiring a key stops {{asset:key}} resolving — but it does nothing about the URL itself, and the
 * URL is the part that leaks. A dead address survives in old sent mail, in a rule somebody wrote
 * before the move, and in the drafting model's own memory of the last twenty emails it read, so it
 * keeps getting typed out literally long after the library stopped pointing at it. That is exactly
 * how the old Australian Side Hustles benefits page was still going out as the join link on
 * 2026-09-15, months after every other asset had moved to knowaguy.com.au.
 *
 * So: retire a key AND leave its old URL on the retired row, and this door refuses any draft
 * carrying it. Banning a URL forever becomes a one-line wingguy_assets call the human can make
 * themselves, and the ban holds no matter which surface or which instruction produced the text.
 *
 * An active row's URL always wins — the same address can be retired under one key and live under
 * another (a page that moved purpose rather than moved house), and the live one is not a dead link.
 *
 * @param {string} html       the draft body, BEFORE token resolution
 * @param {Array}  assetRows  [{asset_key, url, status}] — the tenant's library (getAssets rows)
 * @returns {Array<{assetKey:string, url:string}>} retired links found in the body
 */
function findRetiredUrls(html, assetRows = []) {
  const body = String(html || '');
  const liveUrls = new Set(
    assetRows.filter((a) => a.status !== 'retired' && a.url).map((a) => String(a.url).trim()),
  );
  const hits = [];
  const seen = new Set();
  for (const a of assetRows) {
    if (a.status !== 'retired' || !a.url) continue;
    const url = String(a.url).trim();
    if (liveUrls.has(url) || seen.has(a.asset_key)) continue;
    if (bodyCarriesUrl(body, url)) { seen.add(a.asset_key); hits.push({ assetKey: a.asset_key, url }); }
  }
  return hits;
}

/**
 * Any doubled-brace tokens still in a draft body after the asset pass. {{asset:key}} is this
 * door's to resolve; every OTHER {{...}} belongs to the RULES layer — variables like {{signoff}}
 * are substituted into rule text by the rules renderer before the drafting model ever writes a
 * body, so one arriving here means an upstream surface pasted template text literally. The rules
 * store deliberately leaves unresolved placeholders visible so they get NOTICED — and this door
 * is where "noticed" must mean REFUSED, because past it the text lands in a real mailbox (a
 * draft went out signed literally "{{signoff}}", 2026-08-18).
 */
function findLeftoverPlaceholders(html) {
  return [...new Set(String(html || '').match(/\{\{[^{}]*\}\}/g) || [])];
}

/** Lazy store access — null when no database is configured (local runs degrade gracefully). */
function ledgerStore() {
  if (!(process.env.DATABASE_URL || '').trim()) return null;
  return require('./wingguyRulesStore');
}

/**
 * Render an email's HTML body as readable plain text for chat (strip markup, keep line
 * structure, decode the common entities). Not a general HTML parser — good enough for mail.
 */
function htmlToText(html) {
  let t = String(html || '');
  t = t.replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '');
  t = t.replace(/<!--[\s\S]*?-->/g, '');
  t = t.replace(/<br\s*\/?>/gi, '\n');
  t = t.replace(/<\/(p|div|tr|li|h[1-6]|blockquote|table)>/gi, '\n');
  t = t.replace(/<[^>]+>/g, '');
  t = t.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
  t = t.replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n');
  return t.trim();
}

const BODY_CAP = 6000; // chars of rendered text per message read — keeps chat context sane

// ---------------------------------------------------------------------------
// Follow-up sweep — pure core (Stage A: who-spoke-last + gates + rank)
// ---------------------------------------------------------------------------
// Read-only, stores NOTHING: the list is rebuilt from live data every call (the whole point — a
// stored follow-up list rots, a re-read of the real conversation can't). Merges the email window
// with the LinkedIn history in each lead's Notes, applies the gates (Cease FUP / On-Series suppress
// CADENCE only — a reply or a due deferral always surfaces), and ranks by closeness-to-broken-
// promise. See docs/PREP-ME-FOR-TODAY-FEATURE.md §13.

const SWEEP_WINDOW_DAYS = 90;    // bounds the EMAIL read only — LinkedIn history (Notes) is read full-depth,
                                 // so cadence is open-ended (Guy 2026-08-24, the Louis Nonis gap: a lead must
                                 // never time out of view; only a reply, a Reconnect On park, or Cease FUP
                                 // removes them). Reply/deferral tiers carry their own freshness caps below.
const EMAIL_READ_DAYS = 90;      // how far back we READ email live — the provider depth limit (volume finding
                                 // 2026-07-22, same as the backlog audit). Deep history comes from LinkedIn
                                 // (free, already in Notes); an email-ONLY lead with no LinkedIn history still
                                 // has this horizon — the one honest residual limit of the open-ended cadence.
const CADENCE_OVERDUE_DAYS = 14; // "you spoke last and went silent this long" = a cadence nudge — the floor
                                 // only; there is deliberately NO ceiling (see SWEEP_WINDOW_DAYS note)
// "Ball's in your court" only counts as LIVE if the reply is recent — a reply you haven't answered
// in a couple of days is the one to jump on; past this it's gone cold or been handled elsewhere, so
// it drops off rather than nagging (Guy's call 2026-07-22, after a real-data test surfaced 6-month-
// old dead threads at the top). Reply-owed is ranked MOST-RECENT-FIRST.
const REPLY_LIVE_DAYS = 30;
// Deferral store guard — a Reconnect-On date this far past is treated as stale, not a live "contact
// me on this day". (Reconnect On is engine-written and clean, so this is just belt-and-braces.)
const DEFERRAL_LIVE_DAYS = 45;
// Calendar cross-check: look this far forward for an already-booked meeting with a surfaced lead
// (don't nag someone who's already in your diary). Covers the cadence/deferral horizon comfortably.
const CAL_LOOKAHEAD_DAYS = 60;
// "They said yes to a time, nothing is booked" (Guy 2026-09-14, the Max Dagenais miss): how far
// back a lead's yes still counts, and how many recent lead-replied threads the sweep reads in full
// to look for one. Each candidate costs one message read (the lead's reply); only a reply that
// names a dated slot costs the extra reads of the coach's offer around it.
const ACCEPT_LOOKBACK_DAYS = 21;
const ACCEPT_MAX_THREADS = 30;
// "After a call" (Guy 4 Nov 2026): how long a recorded call keeps someone in front of the triage.
// A week covers a weekend plus a slow-to-file recording; past it, the normal message tiers take over.
const AFTERCALL_DAYS = 7;

// "DD-MM-YY H:MM AM - <Sender Name> - <text>" — the line format inside the Notes LinkedIn block.
const LI_MSG_RE = /^(\d{2})-(\d{2})-(\d{2})\s+\d{1,2}:\d{2}\s*[AP]M\s*-\s*(.+?)\s*-\s*/i;

/**
 * Newest LinkedIn message in a lead's Notes: { ms, inbound } or null. The block is newest-first, so
 * the first parseable line wins. Inbound = the sender line names the LEAD, decided by
 * utils/linkedInSender: the coach's own name is never the lead, then the lead's last name decides.
 * Until 30 Oct 2026 this was `sender.includes(leadFirstName)`, and "Guy Wilson" contained "guy",
 * so Guy's own opener to Guy Newton read as Guy Newton's reply and put him in "Waiting on you".
 * `lead` is {first, last} (a bare string is taken as the first name); `coach` is {name}.
 */
function parseLinkedInLast(notes, lead, coach) {
  const block = String(notes || '');
  const start = block.indexOf('=== LINKEDIN MESSAGES ===');
  if (start === -1) return null;
  let seg = block.slice(start);
  const nextHdr = seg.indexOf('\n=== ', 1);
  if (nextHdr !== -1) seg = seg.slice(0, nextHdr);
  const who = typeof lead === 'string' ? { first: lead } : (lead || {});
  for (const raw of seg.split('\n')) {
    const m = raw.trim().match(LI_MSG_RE);
    if (!m) continue;
    const [, dd, mm, yy, sender] = m;
    const ms = Date.UTC(2000 + Number(yy), Number(mm) - 1, Number(dd));
    if (Number.isNaN(ms)) continue;
    return { ms, inbound: senderIsLead(sender, who, coach) };
  }
  return null;
}

/**
 * TRUE if the lead has EVER sent a LinkedIn message in this Notes history — any line whose sender
 * names them, full depth, NOT windowed. Feeds the cadence gate (Decision B in classifyLead): the
 * question there is "has this person ever actually spoken?", and the newest-line/windowed
 * parseLinkedInLast can't answer it for someone whose only activity is the coach's own opener.
 * Same sender rule as parseLinkedInLast (utils/linkedInSender).
 */
function linkedInEverInbound(notes, lead, coach) {
  const who = typeof lead === 'string' ? { first: lead } : (lead || {});
  if (!String(who.first || '').trim()) return false;
  const block = String(notes || '');
  const start = block.indexOf('=== LINKEDIN MESSAGES ===');
  if (start === -1) return false;
  let seg = block.slice(start);
  const nextHdr = seg.indexOf('\n=== ', 1);
  if (nextHdr !== -1) seg = seg.slice(0, nextHdr);
  for (const raw of seg.split('\n')) {
    const m = raw.trim().match(LI_MSG_RE);
    if (m && senderIsLead(m[4], who, coach)) return true;
  }
  return false;
}

/** Read Airtable's singleSelect cell as a plain string (airtable.js gives a string; be defensive). */
function selectName(v) { return (v && typeof v === 'object' ? v.name : v) || ''; }

const MS_DAY = 86400000;

/**
 * Derive per-lead email signals from the mailbox window, THREAD-AWARE and 1:1-ONLY. A message counts
 * for a lead only on a thread whose participant set (union of from/to/cc across all its messages) is
 * exactly {you, that lead} — i.e. exactly 2 distinct parties, one of them a lead. On such a thread a
 * message FROM the lead is inbound (they wrote to you); anything else is your outbound (by
 * elimination — in your own mailbox the only other party is you). Threads with 3+ parties
 * (introductions, group threads) are ignored, so brokering an intro never manufactures a phantom
 * "reply owed". Pure — no I/O — unit-tested.
 * @param {Array} messages   from mailProvider.listRecent: { fromEmail, toEmails, ccEmails, threadId, date }
 * @param {Set<string>} leadEmails  lowercased lead emails present in the base
 * @returns {Map<string,{lastInboundMs:number|null,lastOutboundMs:number|null}>} keyed by lead email
 */
function computeMailSignals(messages, leadEmails) {
  // Group by thread, collecting each thread's full participant set + its messages.
  const threads = new Map();
  for (const m of (messages || [])) {
    if (!m.date) continue;
    const ms = new Date(m.date).getTime();
    if (Number.isNaN(ms)) continue;
    const tid = m.threadId || `__solo__${m.id}`; // a thread-less message is its own 1-message thread
    let th = threads.get(tid);
    if (!th) { th = { parties: new Set(), msgs: [] }; threads.set(tid, th); }
    const from = (m.fromEmail || '').toLowerCase();
    if (from) th.parties.add(from);
    for (const e of (m.toEmails || [])) if (e) th.parties.add(String(e).toLowerCase());
    for (const e of (m.ccEmails || [])) if (e) th.parties.add(String(e).toLowerCase());
    th.msgs.push({ from, ms });
  }

  const out = new Map();
  for (const th of threads.values()) {
    if (th.parties.size !== 2) continue;          // 3+ parties = intro/group → not a 1:1 reply signal
    let leadEmail = null;
    for (const p of th.parties) if (leadEmails.has(p)) { leadEmail = p; break; }
    if (!leadEmail) continue;                       // neither party is a lead → nothing to attribute
    let sig = out.get(leadEmail);
    if (!sig) { sig = { lastInboundMs: null, lastOutboundMs: null }; out.set(leadEmail, sig); }
    for (const msg of th.msgs) {
      if (msg.from === leadEmail) { if (!sig.lastInboundMs || msg.ms > sig.lastInboundMs) sig.lastInboundMs = msg.ms; }
      else if (!sig.lastOutboundMs || msg.ms > sig.lastOutboundMs) sig.lastOutboundMs = msg.ms; // other party = you
    }
  }
  return out;
}

/**
 * Classify one lead from its merged signals into a surfaced item or null. Pure — no I/O — so the
 * ranking logic is unit-testable. `nowMs`/`todayMidMs` passed in (Date.now is unavailable in some
 * sandboxes and keeps this deterministic for tests).
 */
function classifyLead(lead, { lastInboundMs, lastOutboundMs, everInbound, lastCallMs, nowMs, todayMidMs }) {
  // Deferral tier reads the engine-written `Reconnect On` date. Until that field exists on the bases
  // and the content-read populates it, lead.reconnectOn is null everywhere → no deferral surfaces
  // (deliberate: the rotted legacy Follow-Up Date must NOT drive the engine).
  let deferralLive = false; let deferDays = 0; let reconnectFuture = false;
  if (lead.reconnectOn) {
    const dt = Date.parse(lead.reconnectOn);
    if (!Number.isNaN(dt)) {
      const d = Math.floor((todayMidMs - dt) / MS_DAY); // >0 = past
      if (d >= 0 && d <= DEFERRAL_LIVE_DAYS) { deferralLive = true; deferDays = d; }
      else if (d < 0) { reconnectFuture = true; }       // promised date still ahead → parked (no early cadence nudge)
    }
  }
  const replyWaiting = !!lastInboundMs && (!lastOutboundMs || lastInboundMs > lastOutboundMs);
  const inboundDays = lastInboundMs ? Math.floor((nowMs - lastInboundMs) / MS_DAY) : null;
  const outboundDays = lastOutboundMs ? Math.floor((nowMs - lastOutboundMs) / MS_DAY) : null;
  const cadenceOverdue = !replyWaiting && !!lastOutboundMs && outboundDays >= CADENCE_OVERDUE_DAYS;
  const gated = lead.cease || lead.onSeries; // suppress CADENCE only

  // Reply owed and a due deferral surface even when gated (Cease/Series); cadence is the only thing
  // those gates silence. A FUTURE Reconnect On is different: it's an explicit, dated human decision
  // ("park her till September") usually made BECAUSE of what their last reply said — so it silences
  // the reply signal too, or the parked person re-nags daily until the reply ages out (the Marianne
  // re-nag, observed live 2026-07-23 an hour after stamping her). Known trade-off: a NEW message
  // from a parked lead won't resurface them here until their date — the human's own inbox covers it.
  if (replyWaiting && inboundDays <= REPLY_LIVE_DAYS) {
    if (reconnectFuture) return { tier: null, gatedCadence: true };
    // Cease waiver (Guy 2026-07-28, the Matthew Murray "permanently remove"): dropping a person
    // waives whatever they were owed AT THAT MOMENT — the human saw the open thread and chose to
    // let it go. Only an inbound NEWER than the cease surfaces (a reply is a reply). Leads ceased
    // before the Cease FUP At rollout have no timestamp and keep the old always-surface behavior.
    if (lead.cease && lead.ceaseAtMs && lastInboundMs <= lead.ceaseAtMs) return { tier: null, gatedCadence: true };
    return { tier: 'reply', why: `they replied ${inboundDays}d ago — ball's in your court`, sortKey: -inboundDays, gated };
  }
  if (deferralLive) return { tier: 'deferral', why: `reconnect date reached (${deferDays === 0 ? 'today' : deferDays + 'd ago'})`, sortKey: deferDays, gated };
  // AFTER A CALL (Guy 4 Nov 2026, the Bernard Kassab call): a recorded call is a conversation, but
  // only messages ever made someone appear here - so "let's reconnect in three weeks" said ON a call
  // reached nobody until a message timer fired, and the triage (which already reads calls and
  // already proposes park dates) never saw them in time. A call in the last AFTERCALL_DAYS now puts
  // the person in front of the triage, which reads how it was left and recommends park / draft /
  // drop / clear like any other entry. Nothing is written - Park stays the human's click.
  // Not for someone already parked (their date is the decision), and not for a dropped person unless
  // the call came AFTER the drop (a call is a call, the same waiver line as a reply).
  if (lastCallMs) {
    const callDays = Math.floor((nowMs - lastCallMs) / MS_DAY);
    const ceasedBefore = lead.cease && (!lead.ceaseAtMs || lastCallMs <= lead.ceaseAtMs);
    if (callDays >= 0 && callDays <= AFTERCALL_DAYS && !reconnectFuture && !ceasedBefore) {
      return { tier: 'aftercall', why: `you had a call ${callDays === 0 ? 'today' : callDays === 1 ? 'yesterday' : callDays + 'd ago'} - how was it left?`, sortKey: -callDays, gated: false };
    }
  }
  if (cadenceOverdue) {
    // No upper bound (Guy 2026-08-24): the old 45d ceiling made leads silently time out of view
    // in the crack between this sweep and the point-in-time backlog audit (Louis Nonis, 54d quiet,
    // invisible to both). A lead the coach messaged last now surfaces indefinitely until a real
    // exit: they reply, a Reconnect On park, or Cease FUP. Recent-first sorting keeps the very old
    // ones at the back of the queue rather than in the way.
    if (gated) return { tier: null, gatedCadence: true };                              // Cease/Series → cadence off
    if (reconnectFuture) return { tier: null, gatedCadence: true };                    // parked until their reconnect date → no early nudge
    // Decision B, tightened 2026-08-01: only chase "went quiet" when the person has EVER actually
    // spoken — an inbound in the window, or any LinkedIn message from them in the full history
    // (everInbound). Being connected no longer qualifies on its own: the accept-then-silence
    // pattern (connection taken, "up for a quick Zoom?" ignored) was filling the queue with
    // people who never said a word — silence after zero words is disinterest, not an owed nudge.
    if (!(everInbound || !!lastInboundMs)) return { tier: null, coldCadence: true };
    // Recent-first, like reply-owed: a fresh silence is the most naturally nudgeable (sortKey = -days).
    return { tier: 'cadence', why: `you messaged last, ${outboundDays}d silent`, sortKey: -outboundDays, gated: false };
  }
  return null;
}

// ---------------------------------------------------------------------------
// House style: never let an em/en dash reach a draft. The rule and the reasoning
// now live in utils/houseDashes.js, and the Anthropic client applies it to every
// model response (2026-09-16), so a draft is already clean by the time it lands
// here. This call stays as the belt to that braces: it also catches a body that
// reached the tool some other way, and it runs before asset detection + the
// learn-from-edit ledger, so the RECORDED body matches what actually ships.
const normaliseDashes = houseDashes;

// ---------------------------------------------------------------------------
// Follow-up stamp at DRAFT time (added 2026-07-30)
//
// WHY: the follow-up queue's `Follow-Up Date` was only ever written by the inbound BCC pipe
// (services/inboundEmailService.js — the track@ copy comes back in, the email lands in the lead's
// Notes AND the lead gets stamped +14 days). So an email sent without the BCC emailed the lead but
// never put them in the queue — a SILENT miss that depends on the coach remembering a Bcc line.
// The BCC stays (it writes the profile note and is visible to humans); the QUEUE just stops
// depending on it. Same field, same +14 derivation, same date shape as the inbound path.
//
// Deliberate: this fires when the DRAFT is created, not when it's sent — the draft door is the last
// point Wingguy sees the email at all (the human sends from their own mail client). A draft the
// coach abandons therefore leaves a stamp: that lead surfaces in the queue in 14 days with nothing
// sent, which is a cheap, visible false positive next to the silent miss it replaces.
// ---------------------------------------------------------------------------

const FOLLOWUP_STAMP_DAYS = 14; // matches the inbound BCC stamp — keep the two in step

/**
 * Decide what to write into `Follow-Up Date`, or null for "leave it alone". Pure.
 *
 * IDEMPOTENT BY CONSTRUCTION: the field holds an ABSOLUTE date, so re-stamping the same email is a
 * no-op rather than an accumulation — when the BCC copy arrives minutes later the inbound path
 * derives the same +14 day and rewrites the identical string. An existing stamp that is already
 * the same day or LATER (a hand-set date, a longer-dated promise, or a stamp from a later email in
 * the same thread) is never pulled back in.
 *
 * @param {string|null} existing  the lead's current Follow-Up Date ('YYYY-MM-DD', or ISO datetime)
 * @param {Date} referenceDate    when the email was written (normally now)
 * @returns {string|null} 'YYYY-MM-DD' to write, or null to skip
 */
function chooseFollowUpStamp(existing, referenceDate, days = FOLLOWUP_STAMP_DAYS) {
  const d = new Date(referenceDate);
  if (Number.isNaN(d.getTime())) return null;
  // Same derivation as inboundEmailService (setDate +days → ISO date part), so both doors agree.
  d.setDate(d.getDate() + days);
  const candidate = d.toISOString().split('T')[0];
  const current = String(existing || '').trim().slice(0, 10);
  if (current && current >= candidate) return null; // already due then or later — don't pull it back
  return candidate;
}

/** The coach's OWN addresses — a draft to any of these is a self-reminder, not a lead email. */
const { coachOwnEmails } = require('../utils/coachOwnEmails');

/**
 * Stamp `Follow-Up Date` (+14) on every To recipient that resolves to a lead in the tenant's base.
 *
 * Per-tenant: the base comes from the same `coach` record the draft path already resolved.
 * Lead resolution is inboundEmailService.findLeadByEmail — the SAME matcher (primary {Email}, then
 * the {Alt Emails} fallback) the BCC path uses, so draft-time and BCC-time land on one record.
 * Best-effort throughout: the draft already exists, so a stamp failure must never fail the tool.
 *
 * @returns {{stamped:string[], skipped:string[], failed:string[]}}
 */
async function stampFollowUpForDraft({ coach, recipients, now = new Date() }) {
  const out = { stamped: [], skipped: [], failed: [] };
  if (!coach || !coach.airtableBaseId) {
    out.skipped.push('no Airtable base on this client — nothing stamped');
    return out;
  }
  const clientService = require('./clientService');
  const inbound = require('./inboundEmailService');
  const self = coachOwnEmails(coach);
  let base;
  try { base = clientService.getClientBase(coach.airtableBaseId); }
  catch (e) { out.failed.push(`base unavailable (${e.message})`); return out; }

  const seen = new Set();
  for (const r of recipients) {
    const email = String(r.email || '').trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    if (self.has(email)) { out.skipped.push(`${email} (your own address)`); continue; }

    let lead = null;
    try { lead = await inbound.findLeadByEmail(coach, email); }
    catch (e) { out.failed.push(`${email} (lookup failed: ${e.message})`); continue; }
    if (!lead) { out.skipped.push(`${email} (not a lead in the base)`); continue; }

    const stamp = chooseFollowUpStamp(lead.followUpDate, now);
    if (!stamp) { out.skipped.push(`${email} (already due ${String(lead.followUpDate).slice(0, 10)})`); continue; }
    try {
      await base('Leads').update(lead.id, { 'Follow-Up Date': stamp });
      out.stamped.push(`${email} → ${stamp}`);
    } catch (e) {
      out.failed.push(`${email} (write failed: ${e.message})`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Executor — returns { text, isError? }
// ---------------------------------------------------------------------------

/**
 * The checks every outbound email goes through before it reaches the mailbox - a draft now, or a
 * scheduled send later (services/scheduledEmails.js): house dashes, recipients, the coach's mailbox,
 * asset placeholders resolved, retired links refused, leftover placeholders refused, and the
 * asset-usage gate. Returns { error } (the tool's reply text) or the prepared email.
 */
async function prepareOutbound({ to, subject, html_body, resend_ok } = {}, tenant = TENANT) {
  // House-style guard: strip em/en dashes to a spaced hyphen at the door, before
  // anything downstream reads the text. See normaliseDashes above for the why.
  subject = normaliseDashes(subject);
  html_body = normaliseDashes(html_body);
  const recipients = mailProvider.toParticipants(to);
  if (!recipients.length) return { error: 'Error: at least one "to" recipient ({email, name}) is required.' };
  if (!String(subject || '').trim()) return { error: 'Error: subject is required.' };
  if (!String(html_body || '').trim()) return { error: 'Error: html_body is required (the draft body, as HTML).' };

  const clientService = require('./clientService');
  const coach = await clientService.getClientById(tenant);
  if (!coach) return { error: `Server config error: coach client "${tenant}" not found.` };
  if (!require('./mailProvider').hasMailbox(coach)) {
    return { error: `No mailbox connection on file for "${tenant}" — connect their mail (Unipile account, or a Nylas grant with mail scope) before drafting.` };
  }

  // --- Asset pass: resolve {{asset:key}} tokens, spot library links, enforce the usage gate ---
  const store = ledgerStore();
  let assetRows = [];
  if (store) {
    try { assetRows = await store.getAssets({ tenantId: tenant }); }
    catch (e) { console.warn(`[wingguyMailMcp] asset library read failed (drafting continues): ${e.message}`); }
  }
  const detected = detectAssets(html_body, assetRows);
  // Dead links first — a wrong address that reaches a real person is worse than a typo'd token.
  const dead = findRetiredUrls(html_body, assetRows);
  if (dead.length) {
    const lines = dead.map((d) => `- ${d.url}  (retired as "${d.assetKey}")`);
    return {
      error:
        `Draft NOT created — the body carries a RETIRED link:\n${lines.join('\n')}\n` +
        `Retired means dead: that address must not go to anyone again. Check wingguy_assets for the ` +
        `current link and use that instead (or its {{asset:key}} token). If the link really is live ` +
        `again, un-retire it with wingguy_assets first — this door will not take it while it is retired.`,
    };
  }
  if (detected.unresolved.length) {
    const known = assetRows.filter((a) => a.status !== 'retired' && a.url).map((a) => a.asset_key);
    return {
      error:
        `Draft NOT created — unknown {{asset:...}} placeholder(s): ${detected.unresolved.join(', ')}.\n` +
        (known.length ? `This tenant's asset library has: ${known.join(', ')}.` : 'This tenant\'s asset library is empty (or the store is unreachable) — add the asset with wingguy_assets, or paste the URL directly.'),
    };
  }
  const leftovers = findLeftoverPlaceholders(detected.html);
  if (leftovers.length) {
    return {
      error:
        `Draft NOT created — unresolved placeholder(s) in the body: ${leftovers.join(', ')}.\n` +
        `This tool resolves {{asset:key}} tokens only. Other {{placeholders}} (like {{signoff}}) are ` +
        `substituted into rule text before drafting — a body reaching this door must contain only real ` +
        `words. Replace each placeholder with its actual value (wingguy_variables lists this tenant's ` +
        `values) and call again.`,
    };
  }
  const leadEmails = recipients.map((r) => r.email.toLowerCase());
  if (store && detected.assetKeys.length && !resend_ok) {
    try {
      const prior = await store.getAssetSendSummary({ tenantId: tenant, leadEmails, assetKeys: detected.assetKeys });
      if (prior.length) {
        const lines = prior.map((p) => `- ${p.asset_key} → ${p.lead_email} (${p.times}×, last ${new Date(p.last_sent_at).toISOString().slice(0, 10)})`);
        return {
          error:
            `Draft NOT created — the asset-usage gate: these asset(s) have ALREADY gone to this lead:\n${lines.join('\n')}\n` +
            `Either drop the repeated link from the draft, or (if re-sending is deliberate — e.g. they asked for it again) call wingguy_create_draft again with resend_ok: true.`,
        };
      }
    } catch (e) {
      console.warn(`[wingguyMailMcp] asset gate check failed (drafting continues ungated): ${e.message}`);
    }
  }
  return { coach, recipients, subject: String(subject).trim(), html: detected.html, detected, leadEmails, store };
}

/**
 * What happens once an email has reached the mailbox (a draft made, or a scheduled email sent):
 * the asset ledger, the follow-up stamp and the introduction log. Best-effort throughout - the
 * email exists, so a logging miss returns a warning line, never a failure. Returns the lines.
 */
async function finishOutbound({ tenant, prepared, cc, result, replyToMessageId }) {
  const { coach, recipients, subject, html, detected, leadEmails, store } = prepared;
  // --- Ledger write ---
  let ledgerLine = '';
  if (detected.assetKeys.length) {
    if (store) {
      try {
        await store.recordAssetSends({
          tenantId: tenant, leadEmails, assetKeys: detected.assetKeys,
          draftId: result.draftId || result.messageId || null, threadId: result.threadId, subject,
        });
        ledgerLine = `Asset ledger: logged ${detected.assetKeys.join(', ')} → ${leadEmails.join(', ')} (wingguy_lead_history shows a lead's full record).\n`;
      } catch (e) {
        ledgerLine = `⚠ Asset ledger write FAILED (${e.message}) — the email exists but ${detected.assetKeys.join(', ')} was not recorded.\n`;
      }
    } else {
      ledgerLine = `⚠ Asset(s) ${detected.assetKeys.join(', ')} detected but no database configured — nothing recorded in the ledger.\n`;
    }
  }

  // --- Follow-up stamp: the queue no longer waits on the track@ BCC round-trip ---
  // To recipients only — a Cc'd third party isn't who the email is FOR, and the Bcc is the tracker.
  let followUpLine = '';
  try {
    const stampRes = await stampFollowUpForDraft({ coach, recipients });
    if (stampRes.stamped.length) followUpLine = `Follow-up queued: ${stampRes.stamped.join(', ')} (14 days).\n`;
    if (stampRes.failed.length) followUpLine += `⚠ Follow-up date NOT stamped for ${stampRes.failed.join(', ')} — they won't surface in the queue on their own.\n`;
  } catch (e) {
    followUpLine = `⚠ Follow-up stamp skipped (${e.message}) — the email is fine, but the queue won't pick this lead up unless the BCC lands.\n`;
  }

  // --- Introduction log: an email introducing one of the coach's clients to someone becomes a
  // Referrals row, marked made once the send shows up (services/wingguyIntroductions.js).
  let introLine = '';
  // A reply: who was on the email being answered. Both parties already on it = someone else's
  // introduction, not the coach's. A failed read leaves it unknown and the draft is judged as before.
  let repliedTo = null;
  try {
    if (replyToMessageId) {
      try {
        const orig = await mailProvider.getMessage(coach, replyToMessageId);
        if (orig && orig.ok && orig.message) repliedTo = { from: orig.message.from, to: orig.message.to, cc: orig.message.cc };
      } catch (e) {
        console.warn(`[wingguyMailMcp] could not read the replied-to message for the introduction check (non-fatal): ${e.message}`);
      }
    }
    introLine = await require('./wingguyIntroductions').logIntroductionDraft({
      tenant, coach,
      recipients: [...recipients, ...mailProvider.toParticipants(cc)],
      subject, text: htmlToText(html), threadId: result.threadId,
      selfEmails: coachOwnEmails(coach),
      repliedTo,
    });
  } catch (e) {
    introLine = `⚠ This looks like an introduction but it was NOT logged (${e.message}) - log it with wingguy_referrals action=log direction="From Guy".\n`;
  }
  // Every client's own introductions log (services/introductionsLog.js, 10 Dec 2026) - anyone they
  // introduce counts, not only Guy's clients. Never throws. When Guy's Referrals line already
  // spoke, this one stays quiet so the reply does not say it twice.
  try {
    const own = await require('./introductionsLog').logDrafted({
      tenant,
      recipients: [...recipients, ...mailProvider.toParticipants(cc)],
      subject, text: htmlToText(html), threadId: result.threadId,
      selfEmails: coachOwnEmails(coach),
      repliedTo,
    });
    if (own && !introLine) introLine = own;
  } catch (_) { /* logDrafted never throws; belt and braces */ }
  return { ledgerLine, followUpLine, introLine };
}

/**
 * BANNED WORDS IN AN EMAIL DRAFT (6 Nov 2026). The LinkedIn draft doors refuse a draft that uses a
 * word on the client's banned list (services/wingguyChat.js); this is the same check for an email
 * drafted in chat. It lives HERE and not in prepareOutbound on purpose: prepareOutbound is also
 * the door for scheduled sends, where a refusal has no writer to rewrite it and would quietly
 * stop a client's weekly email. A draft made in chat is refused back to the model, which rewords
 * it on the spot.
 *
 * Returns the hit ({ term, found }) or null. Never throws - a list that cannot be read is no list.
 */
async function bannedWordInEmail({ subject, html_body, to, cc } = {}, tenant = TENANT, deps = {}) {
  try {
    const store = deps.store !== undefined ? deps.store : ledgerStore();
    if (!store) return null;
    const banned = require('../utils/bannedWords');
    const rows = await store.getVariables({ tenantId: tenant });
    const row = (rows || []).find((r) => r && r.var_key === 'never_say_words');
    const terms = banned.parseBannedList(row ? row.value : '');
    if (!terms.length) return null;
    // A word in a recipient's own name is theirs, not the coach's ("Honest Burgers", "Guy Folks").
    const exempt = [...(Array.isArray(to) ? to : []), ...(Array.isArray(cc) ? cc : [])]
      .map((p) => String((p && p.name) || '')).filter(Boolean).join('\n');
    return banned.findBannedWord(banned.emailCheckText(subject, html_body, htmlToText), terms, { exempt });
  } catch (e) {
    console.warn(`[wingguyMailMcp] banned-words read failed for ${tenant} (drafting continues): ${e.message}`);
    return null;
  }
}

async function runCreateDraft({ to, subject, html_body, cc, bcc, reply_to, reply_to_message_id, resend_ok, banned_words_ok } = {}, tenant = TENANT) {
  const prepared = await prepareOutbound({ to, subject, html_body, resend_ok }, tenant);
  if (prepared.error) return { text: prepared.error, isError: true };
  if (!banned_words_ok) {
    const hit = await bannedWordInEmail({ subject: prepared.subject, html_body: prepared.detected.html, to, cc }, tenant);
    if (hit) {
      console.warn(`WINGGUY-BANNED-WORD-GUARD refused "${hit.found}" (email draft) for ${tenant}`);
      return { text: require('../utils/bannedWords').bannedWordEmailRefusal(hit), isError: true };
    }
  }
  const { coach, recipients, detected, leadEmails, store } = prepared;
  subject = prepared.subject;

  const result = await mailProvider.createDraft(coach, {
    subject,
    html: detected.html,
    to: recipients,
    cc,
    bcc,
    replyTo: reply_to,
    replyToMessageId: reply_to_message_id,
  });
  if (!result.ok) return { text: `Draft NOT created. ${result.error}`, isError: true };

  // Learn-from-my-edit (email half): log the generated body so the review tool can later diff it
  // against what ACTUALLY went out after the human edited it in their mail client. Best-effort —
  // the draft exists; a ledger miss must never fail the tool.
  if (store) {
    try {
      await store.recordDraftBody({
        tenantId: tenant,
        draftId: result.draftId,
        threadId: result.threadId,
        toEmail: leadEmails[0],
        subject,
        generated: htmlToText(detected.html),
      });
    } catch (e) {
      console.warn(`[wingguyMailMcp] draft-ledger write failed (non-fatal): ${e.message}`);
    }
  }

  const { ledgerLine, followUpLine, introLine } = await finishOutbound({ tenant, prepared, cc, result, replyToMessageId: reply_to_message_id });

  const toStr = recipients.map((r) => r.email).join(', ');
  const bccStr = mailProvider.toParticipants(bcc).map((r) => r.email).join(', ');
  // Cc is named so a reply-all can be seen to have kept everyone on it (it was left off this line
  // until 5 Nov 2026, so a Cc could not be confirmed from the reply).
  const ccStr = mailProvider.toParticipants(cc).map((r) => r.email).join(', ');
  const threadLine = reply_to_message_id
    ? `Threaded REPLY to message ${reply_to_message_id}${result.threadId ? ` (thread ${result.threadId})` : ''} — it sits in the existing conversation, not as a new email.\n`
    : '';
  return {
    text:
      // Provider-neutral on purpose: this line is read by the CLIENT's Claude and repeated to them.
      // It used to say "(Nylas)" and "no google.com/url wrapping", and Rick Wong (Outlook via
      // Unipile) was told to "open it in Gmail" (4 Sep 2026). We cannot tell Outlook from Gmail for a
      // Unipile tenant, so name neither - point at the Drafts folder of whatever they connected.
      `Draft created in ${coach.clientName || tenant}'s own mailbox. draftId=${result.draftId}
` +
      threadLine +
      ledgerLine +
      followUpLine +
      introLine +
      `To: ${toStr}${ccStr ? ` · Cc: ${ccStr}` : ''}${bccStr ? ` · Bcc: ${bccStr}` : ''} · Subject: ${subject}\n` +
      `It is sitting in the Drafts folder of the email account connected to Wingguy (Outlook, Gmail, whichever was linked - not necessarily Gmail). Open it there, give it a final read, and send. Links are stored exactly as written.`,
  };
}

async function runFindMessage({ from, subject, thread_id, limit } = {}, tenant = TENANT) {
  if (!String(from || '').trim() && !String(subject || '').trim() && !String(thread_id || '').trim()) {
    return { text: 'Error: give at least one of "from" (sender email), "subject", or "thread_id" to search on.', isError: true };
  }

  const clientService = require('./clientService');
  const coach = await clientService.getClientById(tenant);
  if (!coach) return { text: `Server config error: coach client "${tenant}" not found.`, isError: true };
  if (!require('./mailProvider').hasMailbox(coach)) {
    return { text: `No mailbox connection on file for "${tenant}" — connect their mail (Unipile account, or a Nylas grant with mail scope) first.`, isError: true };
  }

  const result = await mailProvider.findMessages(coach, { from, subject, threadId: thread_id, limit });
  if (!result.ok) return { text: `Message search failed. ${result.error}`, isError: true };
  if (!result.messages.length) {
    return { text: 'No messages matched. Try a looser search (sender email only), or check the address is right.' };
  }

  const lines = result.messages.map((m, i) =>
    `${i + 1}. messageId=${m.id} · threadId=${m.threadId}\n` +
    `   From: ${m.from} · ${m.date || 'no date'}\n` +
    `   Subject: ${m.subject || '(none)'}\n` +
    `   ${String(m.snippet || '').slice(0, 140)}`);
  return {
    text:
      `${result.messages.length} message(s), newest first. To draft a threaded reply, pass the messageId of the message being replied to as reply_to_message_id on wingguy_create_draft.\n\n` +
      lines.join('\n'),
  };
}

async function runLeadHistory({ lead_email, limit } = {}, tenant = TENANT) {
  const lead = String(lead_email || '').trim().toLowerCase();
  if (!lead) return { text: 'Error: lead_email is required.', isError: true };
  const store = ledgerStore();
  if (!store) return { text: 'Server config error: no database configured — the asset ledger is unavailable.', isError: true };

  let rows;
  try { rows = await store.getLeadAssetHistory({ tenantId: tenant, leadEmail: lead, limit }); }
  catch (e) { return { text: `Ledger read failed: ${e.message}`, isError: true }; }
  if (!rows.length) {
    return { text: `No assets on record for ${lead} — nothing has been drafted to them through Wingguy. (The ledger starts 2026-07-16; earlier sends are not in it.)` };
  }
  const lines = rows.map((r) =>
    `- ${r.asset_key} · ${new Date(r.sent_at).toISOString().slice(0, 10)} · "${r.subject || '(no subject)'}"${r.thread_id ? ` · thread ${r.thread_id}` : ''}`);
  return {
    text:
      `Assets already sent to ${lead} (${rows.length} entr${rows.length === 1 ? 'y' : 'ies'}, newest first — drafted through Wingguy since 2026-07-16):\n` +
      `${lines.join('\n')}\n` +
      `Per the asset-usage gates, don't send any of these again unless the lead asks (resend_ok: true overrides deliberately).`,
  };
}

async function runReadMessage({ message_id } = {}, tenant = TENANT) {
  const id = String(message_id || '').trim();
  if (!id) return { text: 'Error: message_id is required (find it with wingguy_find_message or wingguy_lead_correspondence).', isError: true };

  const clientService = require('./clientService');
  const coach = await clientService.getClientById(tenant);
  if (!coach) return { text: `Server config error: coach client "${tenant}" not found.`, isError: true };
  if (!require('./mailProvider').hasMailbox(coach)) {
    return { text: `No mailbox connection on file for "${tenant}" — connect their mail (Unipile account, or a Nylas grant with mail scope) first.`, isError: true };
  }

  const result = await mailProvider.getMessage(coach, id);
  if (!result.ok) return { text: `Message read failed. ${result.error}`, isError: true };
  const m = result.message;
  const body = htmlToText(m.body) || String(m.snippet || '');
  const capped = body.length > BODY_CAP ? `${body.slice(0, BODY_CAP)}\n[... truncated — ${body.length - BODY_CAP} more characters]` : body;
  return {
    text:
      `From: ${m.from || '(unknown)'}\nTo: ${m.to || '(unknown)'}${m.cc ? `\nCc: ${m.cc}` : ''}\n` +
      `Date: ${m.date || '(unknown)'}\nSubject: ${m.subject || '(none)'}\n` +
      `(messageId=${m.id} · threadId=${m.threadId} — pass the messageId as reply_to_message_id to reply in this thread.)\n\n` +
      capped,
  };
}

async function runLeadCorrespondence({ lead_email, since_iso, limit } = {}, tenant = TENANT) {
  const lead = String(lead_email || '').trim();
  if (!lead) return { text: 'Error: lead_email is required.', isError: true };
  let receivedAfter;
  let sinceMs;
  if (String(since_iso || '').trim()) {
    sinceMs = Date.parse(String(since_iso).trim());
    if (Number.isNaN(sinceMs)) return { text: 'Error: since_iso must be an ISO 8601 date/time, e.g. "2026-06-01".', isError: true };
    receivedAfter = Math.floor(sinceMs / 1000);
  }

  const clientService = require('./clientService');
  const coach = await clientService.getClientById(tenant);
  if (!coach) return { text: `Server config error: coach client "${tenant}" not found.`, isError: true };
  if (!require('./mailProvider').hasMailbox(coach)) {
    return { text: `No mailbox connection on file for "${tenant}" — connect their mail (Unipile account, or a Nylas grant with mail scope) first.`, isError: true };
  }

  const cap = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 20);
  let result = await mailProvider.findMessages(coach, { anyEmail: lead, receivedAfter, limit: cap });
  if (result.ok && !result.messages.length && sinceMs && (Date.now() - sinceMs) > IMAP_CACHE_DAYS * 86400000) {
    const live = await mailProvider.findMessages(coach, { anyEmail: lead, receivedAfter, limit: cap, queryImap: true });
    if (live.ok) result = live; // a non-IMAP grant may reject the flag — keep the cached answer then
  }
  if (!result.ok) return { text: `Correspondence lookup failed. ${result.error}`, isError: true };
  if (!result.messages.length) {
    return { text: `No emails either way with ${lead}${since_iso ? ` since ${new Date(sinceMs).toISOString().slice(0, 10)}` : ''}.` };
  }

  const leadLc = lead.toLowerCase();
  const lines = result.messages.map((m, i) => {
    const dir = (m.fromEmail || '').toLowerCase() === leadLc ? '⬅ FROM them' : '➡ TO them';
    return `${i + 1}. ${dir} · ${m.date ? m.date.slice(0, 10) : 'no date'} · "${m.subject || '(none)'}"\n` +
      `   ${String(m.snippet || '').slice(0, 140)}\n` +
      `   messageId=${m.id} · threadId=${m.threadId}`;
  });
  return {
    text:
      `${result.messages.length} email(s) with ${lead}, newest first. Read one in full with wingguy_read_message (its message_id); reply in-thread via wingguy_create_draft reply_to_message_id.\n\n` +
      lines.join('\n'),
  };
}

// IMAP grants (e.g. Zoho mail) serve a ~90-day rolling cache; older windows need a live
// query_imap pass. OAuth grants (Gmail/Microsoft) never need it — so try cached first and only
// fall back for old windows, keeping the common case a single round-trip on every provider.
const IMAP_CACHE_DAYS = 90;

async function runLeadRepliedSince({ lead_email, since_iso } = {}, tenant = TENANT) {
  const lead = String(lead_email || '').trim();
  if (!lead) return { text: 'Error: lead_email is required.', isError: true };
  const sinceMs = Date.parse(String(since_iso || '').trim());
  if (Number.isNaN(sinceMs)) return { text: 'Error: since_iso must be an ISO 8601 date/time, e.g. "2026-06-01" or "2026-06-01T00:00:00+10:00".', isError: true };

  const clientService = require('./clientService');
  const coach = await clientService.getClientById(tenant);
  if (!coach) return { text: `Server config error: coach client "${tenant}" not found.`, isError: true };
  if (!require('./mailProvider').hasMailbox(coach)) {
    return { text: `No mailbox connection on file for "${tenant}" — connect their mail (Unipile account, or a Nylas grant with mail scope) first.`, isError: true };
  }

  const receivedAfter = Math.floor(sinceMs / 1000);
  let result = await mailProvider.findMessages(coach, { from: lead, receivedAfter, limit: 3 });
  if (result.ok && !result.messages.length && (Date.now() - sinceMs) > IMAP_CACHE_DAYS * 86400000) {
    const live = await mailProvider.findMessages(coach, { from: lead, receivedAfter, limit: 3, queryImap: true });
    if (live.ok) result = live; // a non-IMAP grant may reject the flag — keep the cached answer then
  }
  if (!result.ok) return { text: `Inbound check failed. ${result.error}`, isError: true };

  const sinceDay = new Date(sinceMs).toISOString().slice(0, 10);
  if (!result.messages.length) {
    return { text: `NO — no inbound email from ${lead} since ${sinceDay}.` };
  }
  const m = result.messages[0];
  return {
    text:
      `YES — ${lead} has replied. Last inbound: ${m.date || 'date unknown'} · "${m.subject || '(no subject)'}"\n` +
      `${String(m.snippet || '').slice(0, 160)}\n` +
      `(messageId=${m.id} · threadId=${m.threadId} — pass the messageId as reply_to_message_id to reply in that thread.)`,
  };
}

// Ranking = closeness-to-broken-promise (the settled 2026-07-21 design): a DUE DATED PROMISE
// outranks a recent reply — forgetting "I said I'd ping you today" costs more than a slow answer.
// (Was reply-first until 2026-07-24, which buried ten due promises below the prepared fold.)
const TIER_ORDER = { unbooked: 0, deferral: 1, reply: 2, aftercall: 3, cadence: 4 };
const TIER_LABEL = { unbooked: '📌 TIME AGREED, NOT BOOKED', reply: '↩ REPLY OWED', deferral: '📅 DEFERRAL DUE', aftercall: '📞 AFTER A CALL', cadence: '⏳ WENT QUIET' };

/**
 * "They said yes to a time and nothing is in your diary" — the I/O half (the pure half is
 * wingguyAcceptedTimes). From the sweep's mailbox window, pick the recent lead-replied threads the
 * coach wrote on (ANY party count — Dean cc'd on the Max thread is exactly the case), read the
 * lead's newest message in full, and only when it names a dated slot read the coach's messages
 * around it to confirm the slot was offered and not since renegotiated. One yes per lead (the
 * newest). Best-effort: a mailbox read that fails just skips that thread.
 * @returns {Promise<{accepted: Map<string,{slot,acceptedOn,offeredOn}>, checked: boolean, reads: number}>}
 */
/** An ISO instant re-expressed in the coach's zone ("2026-09-10T09:50:00.000+10:00"), so its
 *  first ten characters are the coach's civil day. Falls back to the input on a bad zone. */
function inCoachZone(iso, tz) {
  try {
    const { DateTime } = require('luxon');
    const d = DateTime.fromISO(String(iso), { zone: 'utc' }).setZone(tz || 'UTC');
    return d.isValid ? d.toISO() : String(iso);
  } catch (_) { return String(iso); }
}

async function findAcceptedUnbooked(coach, messages, leadEmails, nowMs) {
  const { pickAcceptCandidates, acceptedTimeSignal, stripQuotedDeep, MAX_SLOTS_IN_A_YES } = require('./wingguyAcceptedTimes');
  const { extractOfferedTimes } = require('./wingguyOfferedTimes');
  const accepted = new Map();
  const coachEmails = coachOwnEmails(coach);
  if (!coachEmails.size) return { accepted, checked: false, reads: 0 };
  const tz = coach.timezone || 'UTC';
  // Days are the COACH's days: Max's yes landed 23:50 UTC on the 9th = the morning of the 10th in
  // Brisbane, and "on 10 Sep" is what Guy would say. Offers resolve their missing year from the
  // same day, and the calendar cross-check compares event days in the same zone.
  messages = (messages || []).map((m) => (m && m.date ? { ...m, date: inCoachZone(m.date, tz) } : m));
  const cands = pickAcceptCandidates(messages, { leadEmails, coachEmails, nowMs, lookbackDays: ACCEPT_LOOKBACK_DAYS, max: ACCEPT_MAX_THREADS });
  let reads = 0;
  const bodies = new Map(); // message id -> stripped text (a coach offer is read once, however many replies it has)
  const readText = async (id) => {
    if (bodies.has(id)) return bodies.get(id);
    reads++;
    let text = null;
    try {
      const r = await mailProvider.getMessage(coach, id);
      if (r && r.ok && r.message) text = stripQuotedDeep(stripQuotedTail(htmlToText(r.message.body) || String(r.message.snippet || '')));
    } catch (_) { /* unreadable message = no evidence, never a failure */ }
    bodies.set(id, text);
    return text;
  };
  const day = (iso) => String(iso || '').slice(0, 10);
  const coachFrom = [...coachEmails][0];
  for (const c of cands) {
    for (const lm of c.leadMsgs) {                     // newest first; the first message that names a slot decides
      const leadText = await readText(lm.id);
      if (!leadText) continue;
      const named = extractOfferedTimes(leadText, day(lm.date));
      if (!named.length || new Set(named.map((s) => s.iso)).size > MAX_SLOTS_IN_A_YES) continue;
      const chain = [{ fromEmail: c.leadEmail, date: lm.date, text: leadText }];
      const before = c.coachMsgs.filter((x) => x.ms < lm.ms).reverse().slice(0, 2); // newest first
      let offerFound = false;
      for (const cm of before) {                       // stop at the first coach message that offered slots
        const t = await readText(cm.id);
        if (t == null) continue;
        chain.push({ fromEmail: coachFrom, date: cm.date, text: t });
        if (extractOfferedTimes(t, day(cm.date)).length) { offerFound = true; break; }
      }
      if (!offerFound) continue;
      for (const cm of c.coachMsgs.filter((x) => x.ms > lm.ms).slice(0, 2)) { // did the coach re-offer since? (supersedes)
        const t = await readText(cm.id);
        if (t != null) chain.push({ fromEmail: coachFrom, date: cm.date, text: t });
      }
      const sig = acceptedTimeSignal(chain, { coachEmails, leadEmail: c.leadEmail });
      if (sig) { accepted.set(c.leadEmail, sig); break; }
    }
  }
  return { accepted, checked: true, reads };
}

/**
 * The follow-up sweep core (Stage A), STRUCTURED. Rebuilds "who do I owe a follow-up, and in what
 * order" live from the tenant's mailbox + LinkedIn history (lead Notes) + the gates on each lead
 * record. Stores nothing. Returns { ok, coach, surfaced (ranked, uncapped), counts, ... } for the
 * brief PREPARER and the text tool alike — runFollowupSweep wraps this with cap + formatting.
 */
async function computeFollowupSweep({ window_days, accepted_check } = {}, tenant = TENANT) {
  const clientService = require('./clientService');
  const coach = await clientService.getClientById(tenant);
  if (!coach) return { ok: false, error: `Server config error: coach client "${tenant}" not found.` };
  if (!coach.airtableBaseId) return { ok: false, error: `No Airtable base on file for "${tenant}" — can't read the leads.` };
  // LINKEDIN ONLY (Guy, 3 Dec 2026): a client with no mailbox connected - by choice, because their
  // clients send them confidential mail (Courtney Ives, Paul Faix) - used to be refused outright,
  // and the overnight brief emailed Guy "FAILED" every night. Now the sweep runs on LinkedIn alone:
  // the mail window is empty, the mail-only "they said yes to a time" pass is skipped, and the
  // mailbox is NEVER called (no read, not even one that would fail) - hasMailbox asks the provider
  // the tenant is actually on and deliberately ignores the owner's Nylas env fallback.
  const linkedinOnly = !require('./mailProvider').hasMailbox(coach);

  const windowDays = Math.min(Math.max(parseInt(window_days, 10) || SWEEP_WINDOW_DAYS, 7), 180);
  const nowMs = Date.now();
  // "Today" is the COACH's day, not UTC's (Guy 2026-07-24: a stamp dated "24 July" must fire on
  // his 24 July morning, not at UTC midnight = 10am AEST). Day boundary = midnight in the coach's
  // timezone; falls back to UTC when no timezone is on the client record.
  // Implementation note: Reconnect On values parse as UTC midnight of their civil date, so
  // "today" must be the coach's CIVIL DATE also expressed as UTC midnight — then day arithmetic
  // against stamps stays exact.
  let todayMidMs;
  try {
    const { DateTime } = require('luxon');
    const local = DateTime.fromMillis(nowMs, { zone: coach.timezone || 'UTC' });
    if (!local.isValid) throw new Error('invalid zone');
    todayMidMs = Date.UTC(local.year, local.month - 1, local.day);
  } catch (_) {
    const td = new Date(nowMs);
    todayMidMs = Date.UTC(td.getUTCFullYear(), td.getUTCMonth(), td.getUTCDate());
  }
  const emailDays = Math.min(windowDays, EMAIL_READ_DAYS);         // email read is bounded (deep history = LinkedIn, full depth)
  const emailAfterSec = Math.floor((nowMs - emailDays * MS_DAY) / 1000);

  // --- 1. Leads from the tenant's own base ---
  // NB: `Reconnect On` is NOT read yet — the field doesn't exist on the bases (adding it is a TODO)
  // and requesting an unknown field 422s. The legacy `Follow-Up Date` is deliberately NOT read (rot).
  let records;
  // The Series fields are GUY-ONLY extras (email-series feature; deliberately not in the client
  // template — whether they go multi-tenant is an open question for Guy). Julian's first brief
  // (2026-08-15) died on them: they sat in the ladder's FLOOR, so a base without them exhausted
  // every attempt. They now degrade like any other rolled-out-over-time field — absent simply
  // means nobody in that base is on a series.
  const CORE_LEAD_FIELDS = ['First Name', 'Last Name', 'Email', 'Cease FUP', 'Notes', 'Date Connected', 'LinkedIn Profile URL'];
  const SERIES_FIELDS = ['Series Sent Count', 'Series Unsubscribed'];
  const BASE_LEAD_FIELDS = [...CORE_LEAD_FIELDS, ...SERIES_FIELDS];
  try {
    const base = clientService.getClientBase(coach.airtableBaseId);
    // Engine-written fields roll out over time — a tenant base that predates one 422s on the
    // unknown field, so try richest-first and degrade (that feature simply stays dormant there).
    const FIELD_ATTEMPTS = [
      [...BASE_LEAD_FIELDS, 'Reconnect On', 'Cease FUP At'],
      [...BASE_LEAD_FIELDS, 'Reconnect On'],
      BASE_LEAD_FIELDS,
      [...CORE_LEAD_FIELDS, 'Reconnect On', 'Cease FUP At'],
      [...CORE_LEAD_FIELDS, 'Reconnect On'],
      CORE_LEAD_FIELDS,
    ];
    for (let i = 0; i < FIELD_ATTEMPTS.length; i++) {
      try {
        records = await base('Leads').select({ fields: FIELD_ATTEMPTS[i] }).all();
        break;
      } catch (e) {
        const unknownField = /Reconnect On|Cease FUP At|UNKNOWN_FIELD_NAME|422|INVALID|Unknown field/i.test(e.message);
        if (!unknownField || i === FIELD_ATTEMPTS.length - 1) throw e;
      }
    }
  } catch (e) {
    return { ok: false, error: `Lead read failed: ${e.message}` };
  }

  const leads = [];
  const byEmail = new Map();
  for (const r of records) {
    const f = r.fields || {};
    const email = String(f['Email'] || '').trim().toLowerCase();
    const lead = {
      recId: r.id, // Airtable record id — links to recall_meeting_leads for the dossier's transcripts
      first: f['First Name'] || '',
      last: f['Last Name'] || '',
      email,
      reconnectOn: f['Reconnect On'] || null, // engine's deferral-date store; null where the field is absent/unset
      linkedinUrl: String(f['LinkedIn Profile URL'] || '').trim() || null, // for hyperlinked names in the brief
      cease: selectName(f['Cease FUP']) === 'Yes',
      ceaseAtMs: f['Cease FUP At'] ? Date.parse(f['Cease FUP At']) || null : null, // the waiver line (see classifyLead)
      onSeries: Number(f['Series Sent Count'] || 0) > 0 && f['Series Unsubscribed'] !== true,
      connected: !!f['Date Connected'], // informational since 2026-08-01 — the cadence gate now needs them to have SPOKEN, not just clicked accept
      notes: f['Notes'] || '',
      lastInboundMs: null,
      lastOutboundMs: null,
    };
    leads.push(lead);
    if (email) byEmail.set(email, lead);
  }

  // --- 2. Mail window: ONE paginated read, then THREAD-AWARE 1:1 signals ---
  // The old code marked a lead "inbound" for ANY message they sent into the mailbox and "outbound"
  // for ANY message they were a recipient of — thread-blind and recipient-blind, so every intro Guy
  // brokered (he's cc on a thread between two other people) manufactured a phantom "reply owed".
  // computeMailSignals fixes that: a message only counts on a thread whose participants are exactly
  // {you, that lead} (a real 1:1); intro/group threads (3+ parties) are ignored for reply/cadence.
  const mail = linkedinOnly
    ? { ok: true, messages: [] }
    : await mailProvider.listRecent(coach, { after: emailAfterSec, max: 3000 });
  if (!mail.ok) return { ok: false, error: `Mailbox window read failed: ${mail.error}` };
  const signals = computeMailSignals(mail.messages, new Set(byEmail.keys()));
  for (const [email, sig] of signals) {
    const lead = byEmail.get(email);
    if (lead) { lead.lastInboundMs = sig.lastInboundMs; lead.lastOutboundMs = sig.lastOutboundMs; }
  }
  // --- 2b. "They said yes to a time" — the one signal the 1:1 rule above must NOT filter ---
  // Max Dagenais (2026-09-14): Guy offered three slots, Max picked one and asked for the invite,
  // Dean was cc'd, so the thread had 3 parties and never counted as a reply owed; nothing was
  // booked and nobody noticed for four days. This reads the full bodies it needs (see
  // findAcceptedUnbooked - a minute or so against a busy mailbox), so it runs on request only:
  // the overnight brief asks for it; the live chat sweep tool does not, and says so.
  let acceptedUnbooked = { accepted: new Map(), checked: false, reads: 0 };
  if (accepted_check && !linkedinOnly) {
    try {
      acceptedUnbooked = await findAcceptedUnbooked(coach, mail.messages, new Set(byEmail.keys()), nowMs);
    } catch (e) {
      console.warn(`[wingguyMailMcp] accepted-time check skipped: ${e.message}`);
    }
  }

  // --- 2c. Recent recorded calls (the AFTER A CALL tier - see classifyLead) ---
  // Switched per client (services/recentCalls.aftercallOn); off = an empty map = the sweep is
  // exactly what it was before. Keyed by Airtable record id, the link the transcript store keeps.
  let recentCalls = new Map();
  const recentCallsMod = require('./recentCalls');
  if (recentCallsMod.aftercallOn(tenant)) {
    recentCalls = await recentCallsMod.recentCallsByLead(tenant, { days: AFTERCALL_DAYS, nowMs });
  }

  // --- 3. Merge LinkedIn history, classify, rank ---
  const surfaced = [];
  let gatedCadence = 0;
  let coldCadence = 0;
  // Parked pipeline (Guy 2026-07-23: a calm brief must never look like an empty pipeline) —
  // count future Reconnect On stamps + the soonest one, so the brief can show what's QUEUED.
  let parkedCount = 0;
  let nextReconnect = null;
  for (const lead of leads) {
    if (lead.reconnectOn) {
      const dt = Date.parse(lead.reconnectOn);
      if (!Number.isNaN(dt) && dt > todayMidMs) {
        parkedCount++;
        if (!nextReconnect || lead.reconnectOn < nextReconnect) nextReconnect = lead.reconnectOn;
      }
    }
  }
  const { unbookedLine } = require('./wingguyAcceptedTimes');
  for (const lead of leads) {
    let lastInboundMs = lead.lastInboundMs;
    let lastOutboundMs = lead.lastOutboundMs;
    // A yes with no booking outranks every other tier for that person — it is the most concrete
    // thing owed, and it stays on top until the invite exists (the calendar cross-check drops it)
    // or the coach re-offers (findAcceptedUnbooked treats a fresh offer as superseding).
    const yes = lead.email ? acceptedUnbooked.accepted.get(lead.email) : null;
    if (yes) {
      surfaced.push({
        lead, tier: 'unbooked', why: unbookedLine(yes), gated: false,
        sortKey: -Date.parse(yes.slot.iso), // soonest (or most overdue) slot first
        unbooked: yes,
        signals: { lastInboundMs: lastInboundMs || 0, lastOutboundMs: lastOutboundMs || 0, acceptedSlot: `${yes.slot.iso}|${yes.slot.label}` },
      });
      continue;
    }
    const me = { name: coach && coach.clientName };
    const li = parseLinkedInLast(lead.notes, lead, me);
    if (li) { // FULL depth (2026-08-24): cadence is open-ended, so an old LI outbound is exactly the
              // signal we need. Stale-signal noise is already handled downstream — reply-owed has its
              // own REPLY_LIVE_DAYS freshness cap, and cadence sorts recent-first.
      if (li.inbound) lastInboundMs = Math.max(lastInboundMs || 0, li.ms);
      else lastOutboundMs = Math.max(lastOutboundMs || 0, li.ms);
    }
    const call = recentCalls.get(lead.recId) || null;
    const c = classifyLead(lead, {
      lastInboundMs: lastInboundMs || null,
      lastOutboundMs: lastOutboundMs || null,
      everInbound: linkedInEverInbound(lead.notes, lead, me),
      lastCallMs: call ? call.ms : null,
      nowMs, todayMidMs,
    });
    if (!c) continue;
    if (c.gatedCadence) { gatedCadence++; continue; }
    if (c.coldCadence) { coldCadence++; continue; }
    // signals = the exact facts this classification was computed from. The incremental brief
    // (wingguyFollowupBrief) fingerprints each person on these: same signals = nothing happened =
    // the stored story is still true; any change = re-prep. Deterministic — dates, not judgement.
    const signals = { lastInboundMs: lastInboundMs || 0, lastOutboundMs: lastOutboundMs || 0 };
    if (c.tier === 'aftercall' && call) { signals.lastCallMs = call.ms; signals.callMeetingId = call.meetingId; }
    surfaced.push({ lead, ...c, signals });
  }
  surfaced.sort((a, b) => (TIER_ORDER[a.tier] - TIER_ORDER[b.tier]) || (b.sortKey - a.sortKey));

  // Calendar cross-check: never nag someone already booked with you. Read the forward window ONCE and
  // drop any surfaced lead matched to an upcoming event — by attendee email, or (for email-less
  // leads) by their full name in the event title/attendees. Best-effort: a calendar failure just
  // skips the check (noted in diagnostics), it never breaks the sweep.
  let bookedSuppressed = 0;
  let calChecked = false;
  if (surfaced.length) {
    try {
      const wingguyCalendar = require('./wingguyCalendar');
      const fmt = (ms) => new Date(ms).toISOString().slice(0, 10);
      // The window reaches BACK as far as a yes can be old (ACCEPT_LOOKBACK_DAYS), so an accepted
      // slot that already came and went can be checked against what was actually held. Only the
      // forward half feeds the every-tier suppression below — past events never silence a nudge.
      const cal = await wingguyCalendar.listEventsForCoach(tenant, { date: fmt(todayMidMs - ACCEPT_LOOKBACK_DAYS * MS_DAY), endDate: fmt(todayMidMs + CAL_LOOKAHEAD_DAYS * MS_DAY) });
      if (cal && cal.ok && Array.isArray(cal.events)) {
        calChecked = true;
        const bookedEmails = new Set();
        const titleBlobs = [];
        const eventDaysByEmail = new Map(); // email -> [YYYY-MM-DD of every non-declined event, past and future]
        for (const ev of cal.events) {
          if (ev.isFree) continue; // free/transparent time isn't a booked meeting
          const evDay = ev.start ? inCoachZone(ev.start, coach.timezone).slice(0, 10) : null; // the coach's civil day
          const future = !evDay || Date.parse(`${evDay}T00:00:00Z`) >= todayMidMs;
          for (const a of (ev.attendees || [])) {
            if (!a || !a.email) continue;
            // Response-aware (Celeste, 2026-07-24): a DECLINED invite is NOT a booked meeting —
            // her 12 Jul decline was silencing her whole pipeline. 'needsAction' still counts as
            // booked on purpose: agreed-in-chat leads often never click Accept, and un-suppressing
            // them re-creates the reply-owed false positives. A checkpoint stamp on an unanswered
            // pencil-in invite is silenced only while the event sits ahead — once the event date
            // passes unanswered, the due stamp surfaces (see the every-tier suppression below).
            if (String(a.responseStatus || '').toLowerCase() === 'declined') continue;
            const em = String(a.email).toLowerCase();
            if (evDay) { if (!eventDaysByEmail.has(em)) eventDaysByEmail.set(em, []); eventDaysByEmail.get(em).push(evDay); }
            if (future) bookedEmails.add(em);
          }
          if (future) titleBlobs.push(`${ev.summary || ''} ${(ev.attendees || []).map((a) => a.displayName || '').join(' ')}`.toLowerCase());
        }
        const kept = [];
        for (const s of surfaced) {
          const email = (s.lead.email || '').toLowerCase();
          if (s.tier === 'unbooked') {
            // Resolved when ANY event with them sits on or after the day they said yes — the
            // invite went out (whatever the title), or the meeting was held. An older event
            // (the intro call the offer came out of) is not the one they agreed to.
            const days = eventDaysByEmail.get(email) || [];
            const since = String(s.unbooked.acceptedOn || '').slice(0, 10);
            if (days.some((d) => d >= since)) { bookedSuppressed++; continue; }
            kept.push(s);
            continue;
          }
          // A real upcoming booking silences EVERY tier, due stamps included (Guy 2026-07-29,
          // Rosh Java: a due "check back" note on an already-rebooked lead is noise). The stamp
          // is NOT cleared — if the booking is cancelled or passes, it stops matching the forward
          // window and the due note surfaces again, so the safety net survives, just quieter.
          const full = `${s.lead.first} ${s.lead.last}`.trim().toLowerCase();
          const emailHit = !!email && bookedEmails.has(email);
          const nameHit = !!s.lead.first && !!s.lead.last && titleBlobs.some((b) => b.includes(full));
          if (emailHit || nameHit) { bookedSuppressed++; continue; }
          kept.push(s);
        }
        surfaced.length = 0; surfaced.push(...kept);
      }
    } catch (e) {
      console.warn(`[wingguyMailMcp] followup calendar cross-check skipped: ${e.message}`);
    }
  }

  return {
    ok: true,
    coach,
    surfaced,
    counts: {
      gatedCadence, coldCadence, bookedSuppressed, calChecked, leadsScanned: leads.length, parkedCount, nextReconnect,
      acceptChecked: acceptedUnbooked.checked, acceptReads: acceptedUnbooked.reads, unbooked: surfaced.filter((s) => s.tier === 'unbooked').length,
    },
    mailInfo: { count: mail.messages.length, partialError: mail.partialError || null, truncated: !!mail.truncated },
    windowDays,
    emailDays,
    linkedinOnly,
  };
}

/**
 * The follow-up sweep TOOL: computeFollowupSweep + cap + plain-text formatting.
 */
async function runFollowupSweep({ window_days, limit } = {}, tenant = TENANT) {
  const r = await computeFollowupSweep({ window_days }, tenant);
  if (!r.ok) return { text: r.error, isError: true };
  const cap = Math.min(Math.max(parseInt(limit, 10) || 5, 1), 100);
  const { surfaced, counts, mailInfo, windowDays, emailDays, linkedinOnly } = r;
  const { gatedCadence, coldCadence, bookedSuppressed, calChecked } = counts;
  const emailPart = linkedinOnly ? 'no email connected - LinkedIn only' : `email ${emailDays}d`;

  if (!surfaced.length) {
    const booked = bookedSuppressed ? `, ${bookedSuppressed} already booked` : '';
    return { text: `No follow-ups surfaced. (${counts.leadsScanned} leads scanned — ${emailPart}, LinkedIn full history; suppressed ${gatedCadence} Cease/Series + ${coldCadence} cold-outreach cadence${booked}.)` };
  }
  const shown = surfaced.slice(0, cap);
  const more = surfaced.length - shown.length;
  const lines = shown.map((s, i) => {
    const name = `${s.lead.first} ${s.lead.last}`.trim() || s.lead.email || '(no name)';
    const gate = s.gated ? ' [Cease/Series — surfaced anyway: a real obligation, not cadence]' : '';
    return `${i + 1}. ${TIER_LABEL[s.tier]} · ${name}${s.lead.email ? ` <${s.lead.email}>` : ''} — ${s.why}${gate}`;
  });
  return {
    text:
      `Top ${shown.length} of ${surfaced.length} follow-up${surfaced.length === 1 ? '' : 's'} (live, nothing stored):\n` +
      lines.join('\n') +
      (more > 0 ? `\n(${more} more behind these — call again with limit to show all.)` : '') +
      (linkedinOnly ? '\n(LinkedIn only - no email is connected for this client, by their choice, so nobody is surfaced from email.)' : '') +
      `\n[diagnostics — do not relay unless asked: ${counts.leadsScanned} leads scanned; ${linkedinOnly ? 'no mailbox (LinkedIn only)' : `${mailInfo.count} emails/${emailDays}d${mailInfo.partialError ? ' ⚠PARTIAL' : (mailInfo.truncated ? ' ⚠capped' : '')}`}, LinkedIn full history; suppressed ${gatedCadence} Cease/Series + ${coldCadence} cold-outreach${calChecked ? ` + ${bookedSuppressed} already-booked` : ''}. ` +
      `TIME AGREED, NOT BOOKED = you offered dated slots, they named one in their reply (≤${ACCEPT_LOOKBACK_DAYS}d, any thread incl. cc'd people), and no event with them sits in your calendar on or after that reply - send the invite (this check runs in the OVERNIGHT brief and the queue, not in this live sweep); REPLY OWED = a lead replied last on a 1:1 thread (≤${REPLY_LIVE_DAYS}d), ball in your court — intro/group threads (3+ parties) are NOT counted; DEFERRAL DUE = a stamped Reconnect On date has arrived (≤${DEFERRAL_LIVE_DAYS}d past), ranks above cadence; AFTER A CALL = a recorded call with them in the last ${AFTERCALL_DAYS}d (switched on per client) - the overnight brief reads how it was left and recommends park/draft/drop;WENT QUIET = you spoke last ${CADENCE_OVERDUE_DAYS}d+ ago on a 1:1 thread (no upper limit — only a reply, a park, or Cease FUP removes someone), connected/replied leads only, freshest silence first. A FUTURE Reconnect On parks a lead from cadence until then. Calendar cross-check ${calChecked ? 'ON (already-booked leads dropped)' : '⚠ SKIPPED this run (calendar read failed) — verify already-booked before nudging'}.]`,
  };
}

// ---------------------------------------------------------------------------
// Set / clear a lead's Reconnect On — the engine's deferral-date WRITE path
// ---------------------------------------------------------------------------

/**
 * Stamp (or clear) a lead's `Reconnect On` date — the "ping them ~this date" promise that the
 * follow-up sweep surfaces at the DEFERRAL DUE tier and parks cadence against until then.
 * Find the lead by email (preferred) or a name substring in the tenant's own base, then write the
 * field. Empty/omitted `reconnect_on` CLEARS it (un-park). The chat is expected to have CONFIRMED
 * the date with the human first (propose-then-confirm) — this is the write, not the proposal.
 */
async function runSetReconnect({ lead_email, lead_name, reconnect_on } = {}, tenant = TENANT) {
  const clientService = require('./clientService');
  const coach = await clientService.getClientById(tenant);
  if (!coach) return { text: `Server config error: coach client "${tenant}" not found.`, isError: true };
  if (!coach.airtableBaseId) return { text: `No Airtable base on file for "${tenant}" — can't set a reconnect date.`, isError: true };

  const email = String(lead_email || '').trim().toLowerCase();
  const name = String(lead_name || '').trim();
  if (!email && !name) return { text: 'Give me a lead_email (preferred) or lead_name to find the lead.', isError: true };

  // Empty reconnect_on = CLEAR. Otherwise parse and normalise to YYYY-MM-DD (the date field's shape).
  let dateVal = null;
  const raw = String(reconnect_on == null ? '' : reconnect_on).trim();
  if (raw) {
    const t = Date.parse(raw);
    if (Number.isNaN(t)) return { text: `Couldn't read "${reconnect_on}" as a date — give an ISO date like 2026-08-15.`, isError: true };
    dateVal = new Date(t).toISOString().slice(0, 10);
  }

  const FIELD_ABSENT = /Reconnect On|Unknown field|UNKNOWN_FIELD_NAME|INVALID_/i;
  const base = clientService.getClientBase(coach.airtableBaseId);
  const esc = (s) => String(s).replace(/"/g, '\\"');
  const formula = email
    ? `LOWER({Email}) = "${esc(email)}"`
    : `FIND(LOWER("${esc(name)}"), LOWER({First Name} & " " & {Last Name})) > 0`;

  let matches;
  try {
    matches = await base('Leads').select({ filterByFormula: formula, fields: ['First Name', 'Last Name', 'Email', 'Reconnect On'], maxRecords: 10 }).all();
  } catch (e) {
    if (FIELD_ABSENT.test(e.message)) return { text: `The "Reconnect On" field isn't on this client's base yet — add it (scripts/add-reconnect-on-field.js) before stamping reconnect dates.`, isError: true };
    return { text: `Lead lookup failed: ${e.message}`, isError: true };
  }

  if (!matches.length) return { text: `No lead found matching ${email ? `email ${email}` : `name "${name}"`}. (Try the other identifier, or create the lead first.)`, isError: true };
  if (matches.length > 1) {
    const list = matches.slice(0, 8).map((r) => `- ${`${r.fields['First Name'] || ''} ${r.fields['Last Name'] || ''}`.trim()}${r.fields['Email'] ? ` <${r.fields['Email']}>` : ''}`).join('\n');
    return { text: `More than one lead matches "${name || email}" — tell me which, or pass lead_email:\n${list}` };
  }

  const rec = matches[0];
  try {
    await base('Leads').update(rec.id, { 'Reconnect On': dateVal });
  } catch (e) {
    if (FIELD_ABSENT.test(e.message)) return { text: `The "Reconnect On" field isn't on this client's base yet — add it first.`, isError: true };
    return { text: `Couldn't write Reconnect On: ${e.message}`, isError: true };
  }

  const who = `${rec.fields['First Name'] || ''} ${rec.fields['Last Name'] || ''}`.trim() || rec.fields['Email'] || rec.id;
  return {
    text: dateVal
      ? `Set ${who}'s Reconnect On to ${dateVal}. They'll surface at the top of your follow-ups (DEFERRAL DUE) from that day, and won't be nudged before then.`
      : `Cleared ${who}'s Reconnect On — no longer parked to a date.`,
  };
}

// ---------------------------------------------------------------------------
// Cease follow-ups — the permanent "drop this lead" flag, settable from chat
// ---------------------------------------------------------------------------

/**
 * Set (or unset) a lead's Cease FUP flag — the permanent "never chase this person on a timer
 * again". Also clears any Reconnect On stamp when ceasing (a dropped lead shouldn't resurface on
 * a date). Nothing is sent; this is pure record-keeping. Same lead lookup as runSetReconnect.
 */
async function runCeaseFollowups({ lead_email, lead_name, cease } = {}, tenant = TENANT) {
  const clientService = require('./clientService');
  const coach = await clientService.getClientById(tenant);
  if (!coach || !coach.airtableBaseId) return { text: `No Airtable base on file for "${tenant}".`, isError: true };
  const email = String(lead_email || '').trim().toLowerCase();
  const name = String(lead_name || '').trim();
  if (!email && !name) return { text: 'Give me a lead_email (preferred) or lead_name.', isError: true };
  const turningOn = cease !== false; // default = cease
  const base = clientService.getClientBase(coach.airtableBaseId);
  const esc = (s) => String(s).replace(/"/g, '\\"');
  const formula = email
    ? `LOWER({Email}) = "${esc(email)}"`
    : `FIND(LOWER("${esc(name)}"), LOWER({First Name} & " " & {Last Name})) > 0`;
  let matches;
  try {
    matches = await base('Leads').select({ filterByFormula: formula, fields: ['First Name', 'Last Name', 'Email', 'Cease FUP'], maxRecords: 10 }).all();
  } catch (e) { return { text: `Lead lookup failed: ${e.message}`, isError: true }; }
  if (!matches.length) return { text: `No lead found matching ${email ? `email ${email}` : `name "${name}"`}.`, isError: true };
  if (matches.length > 1) {
    const list = matches.slice(0, 8).map((r) => `- ${`${r.fields['First Name'] || ''} ${r.fields['Last Name'] || ''}`.trim()}${r.fields['Email'] ? ` <${r.fields['Email']}>` : ''}`).join('\n');
    return { text: `More than one lead matches — tell me which, or pass lead_email:\n${list}` };
  }
  const rec = matches[0];
  try {
    const fields = { 'Cease FUP': turningOn ? 'Yes' : 'No' };
    if (turningOn) fields['Reconnect On'] = null; // a dropped lead shouldn't resurface on a stamp
    // The cease MOMENT is the waiver line (Guy 2026-07-28, the Matthew Murray "permanently
    // remove"): anything they were owed BEFORE it is deliberately let go along with them; an
    // inbound NEWER than it still surfaces (a reply is a reply). Cleared on re-open.
    fields['Cease FUP At'] = turningOn ? new Date().toISOString() : null;
    try {
      await base('Leads').update(rec.id, fields);
    } catch (e) {
      // Base predates the Cease FUP At rollout — the cease itself must never fail on that.
      if (!/Cease FUP At|Unknown field|UNKNOWN_FIELD_NAME|INVALID_/i.test(e.message)) throw e;
      delete fields['Cease FUP At'];
      await base('Leads').update(rec.id, fields);
    }
  } catch (e) { return { text: `Couldn't update Cease FUP: ${e.message}`, isError: true }; }
  const who = `${rec.fields['First Name'] || ''} ${rec.fields['Last Name'] || ''}`.trim() || rec.fields['Email'] || rec.id;
  return {
    text: turningOn
      ? `${who} dropped — Cease FUP set (and any reconnect stamp cleared). No timer will ever chase them again, and anything they were owed up to this moment is waived with them. NOTE: if they personally send a NEW message in future, that still surfaces (a reply is a reply). Nothing was sent.`
      : `${who} re-opened — Cease FUP cleared; normal follow-up cadence applies again.`,
  };
}

// ---------------------------------------------------------------------------
// Prepared brief — instant read + background rebuild (see wingguyFollowupBrief.js)
// ---------------------------------------------------------------------------

/** Serve the STORED brief instantly — no computation at ask time. */
async function runFollowupBriefRead(_args = {}, tenant = TENANT) {
  const brief = require('./wingguyFollowupBrief');
  let row;
  try { row = await brief.getBrief(tenant); }
  catch (e) { return { text: `Brief store unavailable: ${e.message}`, isError: true }; }
  if (!row) {
    return { text: 'No prepared brief exists yet for this coach. Start one with wingguy_prepare_brief (~2-3 minutes, runs in the background), or fall back to the live wingguy_followup_sweep.' };
  }
  if (row.status === 'preparing' && !row.payload) {
    return { text: `The first brief is being prepared right now (started ${row.started_at}). Ask again in a minute or two.` };
  }
  const text = brief.formatBrief(row);
  if (!text) return { text: `No brief content stored${row.error ? ` (last preparation failed: ${row.error})` : ''}. Run wingguy_prepare_brief.`, isError: true };
  // Self-healing routing (works even when a chat cached old tool descriptions): a general
  // follow-up ask must land on the ACTION QUEUE, not this status store.
  const redirect = 'ROUTING NOTE TO ASSISTANT: if the human asked generally for their follow-ups / what\'s due / who they owe, do NOT present this — call wingguy_queue NOW and present THAT (a ranked action to-do list). Use the data below ONLY for a specific person\'s detail (jog/draft/push params) or an explicit status question.\n' + LEVERS_NOTE + '\n\n';
  const note = row.status === 'error' ? `⚠ The LATEST preparation failed (${row.error}) — this is the previous brief.\n` : (row.status === 'preparing' ? '(A fresh brief is being prepared right now — this is the previous one.)\n' : '');
  // Backlog ledger (cheap PG read): the daily brief must show the OTHER queue exists too.
  let backlogLine = '';
  try {
    const bl = await require('./wingguyBacklogAudit').getWorklist(tenant);
    if (bl && bl.payload) {
      const bp = typeof bl.payload === 'string' ? JSON.parse(bl.payload) : bl.payload;
      const pending = (bp.items || []).filter((i) => i.status === 'pending').length;
      if (pending) backlogLine = `\nBACKLOG (relay this): ${pending} older neglected follow-ups pending in the backlog worklist — say "show my backlog" to work them.`;
    }
  } catch (_) { /* footer is best-effort */ }
  // Learn-from-my-edit surfacing (Guy 2026-08-06): the review tool is invisible unless something
  // points at it, and the brief is where the human already is every day. ONE line, gated hard:
  // only when a few real edits have accumulated, and never twice about the same batch (the
  // high-water mark in the store only re-arms when a NEWER pair lands).
  let editNudgeLine = '';
  try {
    const rulesStore = require('./wingguyRulesStore');
    const st = await rulesStore.getEditNudgeState({ tenantId: tenant });
    if (st.nudge) {
      editNudgeLine = `\nEDITS WORTH A LOOK (relay this once, ONE line): ${st.pendingCount} recent sends went out different from what Wingguy drafted. Say "review my edits" to see what changed - a repeated change can become an instruction so future drafts come out right first time.`;
      await rulesStore.markEditNudge({ tenantId: tenant, pairId: st.maxPendingId });
    }
  } catch (_) { /* footer is best-effort */ }
  return { text: redirect + note + text + backlogLine + editNudgeLine };
}

/** Kick a background rebuild and return immediately — the human never waits on it. */
async function runPrepareBrief(_args = {}, tenant = TENANT) {
  const brief = require('./wingguyFollowupBrief');
  try {
    const row = await brief.getBrief(tenant);
    if (row && row.status === 'preparing' && row.started_at && (Date.now() - new Date(row.started_at).getTime()) < 10 * 60 * 1000) {
      return { text: `A preparation is already running (started ${row.started_at}). Ask for the brief in a minute or two.` };
    }
  } catch (e) { return { text: `Brief store unavailable: ${e.message}`, isError: true }; }
  setImmediate(() => {
    require('./wingguyFollowupBrief').prepareFollowupBrief(tenant)
      .then((r) => console.log(`[wingguyMailMcp] brief prepared for ${tenant}: ${JSON.stringify(r)}`))
      .catch((e) => console.error(`[wingguyMailMcp] brief prepare crashed for ${tenant}: ${e.message}`));
  });
  return { text: 'Preparation started in the background (~2-3 minutes: sweep → read each top thread → triage → pre-write the reply drafts into the mailbox). Serve wingguy_followup_brief shortly — do NOT make the human wait on this call.' };
}


// ---------------------------------------------------------------------------
// Scheduled sends (coach-only, Guy 24 Oct 2026) - services/scheduledEmails.js
// ---------------------------------------------------------------------------

/** Scheduling sends for real, so it is the coach's alone - a client's Claude still makes drafts. */
async function coachGate(tenant) {
  const all = await require('./clientService').getAllClients();
  return (all || []).some((c) => c.coach && c.coach === tenant);
}

async function runScheduleEmail(args = {}, tenant = TENANT) {
  if (!(await coachGate(tenant))) return { text: 'Scheduling is coach-only. Use wingguy_create_draft - the draft lands in your Drafts folder to send yourself.', isError: true };
  const r = await require('./scheduledEmails').schedule(tenant, args);
  return r.ok ? { text: r.text } : { text: r.text, isError: true };
}

async function runScheduledEmails(args = {}, tenant = TENANT) {
  if (!(await coachGate(tenant))) return { text: 'The scheduled queue is coach-only.', isError: true };
  const q = require('./scheduledEmails');
  const action = String(args.action || 'list').trim().toLowerCase();
  const id = Number(args.id);
  const needId = () => (!Number.isInteger(id) || id <= 0 ? { text: 'Which one? Pass id (the #number from the list).', isError: true } : null);
  let r;
  switch (action) {
    case 'list': return { text: await q.listText(tenant) };
    case 'show': { const e = needId(); if (e) return e; r = await q.showText(tenant, id); break; }
    case 'approve': { const e = needId(); if (e) return e; r = await q.approve(tenant, id); break; }
    case 'edit': { const e = needId(); if (e) return e; r = await q.editEmail(tenant, id, { subject: args.subject, html_body: args.html_body }); break; }
    case 'cancel': { const e = needId(); if (e) return e; r = await q.cancel(tenant, id); break; }
    case 'move': { const e = needId(); if (e) return e; r = await q.move(tenant, id, args.send_at); break; }
    case 'send_now': { const e = needId(); if (e) return e; r = await q.sendNow(tenant, id); break; }
    case 'away': r = await q.setAway(tenant, args.from, args.until); break;
    case 'back': r = await q.clearAway(tenant); break;
    default: return { text: `Unknown action "${action}". Use list, show, approve, edit, cancel, move, send_now, away or back.`, isError: true };
  }
  return r.ok ? { text: r.text } : { text: r.text, isError: true };
}

// ---------------------------------------------------------------------------
// Definition — one source of truth for name/description/schema
// ---------------------------------------------------------------------------

const RECIP_DESC = 'Recipients as objects {email, name}. name is optional but preferred (shows in the To line).';

const REPLY_ID_DESC =
  'Optional: to make this draft a threaded REPLY in an existing conversation, pass the message id of the message being replied to (find it with wingguy_find_message). The reply headers are set and the draft is filed on that thread. Omit for a fresh standalone email.';

const RESEND_OK_DESC =
  'Optional: set true ONLY when deliberately re-sending an asset this lead already received (e.g. they asked for the link again). Without it the asset-usage gate refuses a draft that repeats an asset to the same lead.';

const BANNED_OK_DESC =
  'Optional: set true ONLY when a draft was refused for using a word on the human\'s banned-words list AND the human wrote that exact wording themselves or has told you to keep it. Otherwise reword the email and call again without it.';

const TOOL_DEFS = [
  {
    name: 'wingguy_create_draft',
    description:
      'THE DOOR FOR "send X an email", "email X", "email me", "shoot them a note" - any ask to send or write an email, including one to the coach themselves. Create an email DRAFT (never sends) in the coach\'s own connected mailbox (Outlook, Gmail or other - whatever they linked) with hyperlinks intact. Never reply that you cannot send email: write the draft here instead and tell them it is in their Drafts folder to read and send. ALWAYS use this for email drafts, never any other email connector — links land exactly as written (other connectors rewrite them), and it threads: pass reply_to_message_id (from wingguy_find_message) and the draft lands IN the existing conversation. html_body is the full HTML body; put real <a href="...">text</a> links in and they are stored exactly as written; {{asset:key}} placeholders resolve to the asset library\'s stored URL. DEAD LINKS: a body carrying the URL of a RETIRED asset is refused outright - when a link moves, the old address is banned, so never reproduce a URL from an old email or from memory; take links from the asset library. ASSET GATE: library links in the body are logged per-lead at draft time, and a draft repeating an asset to the same lead is refused unless resend_ok — check wingguy_lead_history when unsure. FOLLOW-UP: creating the draft also stamps the lead\'s Follow-Up Date to 14 days out (To recipients that match a lead; never the coach\'s own address, and never pulled back from a later date already set), so the person enters the follow-up queue whether or not the tracking BCC is used. INTRODUCTIONS: a draft to exactly two people (To + Cc) that reads as an introduction is recorded in the human\'s introductions by itself (the reply says so) - never log it again with wingguy_introductions or wingguy_referrals. Before drafting one, check the pair with wingguy_introductions action=met. Returns a draftId; the coach opens the draft, reads it, and sends it themselves.',
    zodSchema: {
      to: z.array(z.object({ email: z.string(), name: z.string().optional() })).describe(RECIP_DESC),
      subject: z.string().describe('The email subject line.'),
      html_body: z.string().describe('The full email body as HTML. Use real <a href="…">…</a> anchors for links — they land clean (no redirect wrapping).'),
      cc: z.array(z.object({ email: z.string(), name: z.string().optional() })).optional().describe('Optional Cc recipients {email, name}.'),
      bcc: z.array(z.object({ email: z.string(), name: z.string().optional() })).optional().describe('Optional Bcc recipients {email, name} — e.g. the tracking address.'),
      reply_to: z.array(z.object({ email: z.string(), name: z.string().optional() })).optional().describe('Optional Reply-To {email, name}.'),
      reply_to_message_id: z.string().optional().describe(REPLY_ID_DESC),
      resend_ok: z.boolean().optional().describe(RESEND_OK_DESC),
      banned_words_ok: z.boolean().optional().describe(BANNED_OK_DESC),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        to: { type: 'array', description: RECIP_DESC, items: { type: 'object', properties: { email: { type: 'string' }, name: { type: 'string' } }, required: ['email'] } },
        subject: { type: 'string', description: 'The email subject line.' },
        html_body: { type: 'string', description: 'The full email body as HTML. Use real <a href="…">…</a> anchors for links — they land clean (no redirect wrapping).' },
        cc: { type: 'array', description: 'Optional Cc recipients {email, name}.', items: { type: 'object', properties: { email: { type: 'string' }, name: { type: 'string' } }, required: ['email'] } },
        bcc: { type: 'array', description: 'Optional Bcc recipients {email, name} — e.g. the tracking address.', items: { type: 'object', properties: { email: { type: 'string' }, name: { type: 'string' } }, required: ['email'] } },
        reply_to: { type: 'array', description: 'Optional Reply-To {email, name}.', items: { type: 'object', properties: { email: { type: 'string' }, name: { type: 'string' } }, required: ['email'] } },
        reply_to_message_id: { type: 'string', description: REPLY_ID_DESC },
        resend_ok: { type: 'boolean', description: RESEND_OK_DESC },
        banned_words_ok: { type: 'boolean', description: BANNED_OK_DESC },
      },
      required: ['to', 'subject', 'html_body'],
    },
    run: runCreateDraft,
  },
  {
    name: 'wingguy_schedule_email',
    description:
      'COACH-ONLY. SEND an email from the coach\'s own mailbox at a set time, instead of leaving a draft. Use it when the coach says "schedule it" (or "schedule a bunch" while away) for an email they have ALREADY READ IN THIS CHAT - a weekly client email, an introduction, any email. Never schedule anything the coach has not seen and agreed in chat; when unsure, make a draft (wingguy_create_draft). Same checks as a draft at scheduling time (asset placeholders, retired links, the asset-usage gate, dashes) and again just before it goes. WHEN, if send_at is not given, in the RECIPIENT\'s time zone (their client record, else the coach\'s), never a weekend: kind=weekly -> Wednesday 9:30am; kind=intro -> Tuesday 9:30am, moved on a week at a time so nobody gets two introductions in one week; kind=email -> the next weekday 9:30am. While the coach is AWAY (wingguy_scheduled_emails action=away), introductions wait for their return and weekly emails should be ideas and inspiration only - no call offers, nothing that needs the coach to reply. A weekly email (pass client) skips that client\'s planned weekly email for the same week, and once sent it goes on their touch record and their note (note = the line to add; default: subject + a summary). An introduction is logged in Referrals once it goes, like a draft. Just before sending it is HELD, not sent, if: sending is off on this server, the address no longer takes mail, a weekly-email client unsubscribed or is no longer active, the two people were introduced by another email meanwhile, or the coach emailed the person himself since scheduling. Replies say when it goes (their time and the coach\'s) - tell the coach that, plainly.',
    zodSchema: {
      to: z.array(z.object({ email: z.string(), name: z.string().optional() })).describe(RECIP_DESC),
      subject: z.string().describe('The email subject line.'),
      html_body: z.string().describe('The full email body as HTML - exactly what was agreed in chat.'),
      cc: z.array(z.object({ email: z.string(), name: z.string().optional() })).optional().describe('Optional Cc recipients (an introduction: the second person).'),
      bcc: z.array(z.object({ email: z.string(), name: z.string().optional() })).optional().describe('Optional Bcc recipients {email, name} - e.g. the tracking address.'),
      reply_to_message_id: z.string().optional().describe(REPLY_ID_DESC),
      resend_ok: z.boolean().optional().describe(RESEND_OK_DESC),
      kind: z.enum(['weekly', 'intro', 'email']).optional().describe('weekly (a client\'s weekly email - pass client) | intro (two people introduced) | email (anything else). Worked out from the email when left out.'),
      client: z.string().optional().describe('weekly: the client it is for (name or id).'),
      send_at: z.string().optional().describe('Optional time: a date "2026-11-03" (9:30am their time), a local time "2026-11-03T10:00" (the recipient\'s zone), or a full ISO time. Leave out for the default slot.'),
      note: z.string().optional().describe('weekly: the line added to the client\'s note once it goes (what they got, what not to repeat).'),
      needs_ok: z.boolean().optional().describe('true = an email the coach has NOT read yet (Claude wrote it for him to review): it waits as NEEDS YOUR OK and never sends until he approves it on the portal\'s Scheduled page or in chat.'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        to: { ...{ type: 'array', items: { type: 'object', properties: { email: { type: 'string' }, name: { type: 'string' } }, required: ['email'] } }, description: RECIP_DESC },
        subject: { type: 'string', description: 'The email subject line.' },
        html_body: { type: 'string', description: 'The full email body as HTML - exactly what was agreed in chat.' },
        cc: { ...{ type: 'array', items: { type: 'object', properties: { email: { type: 'string' }, name: { type: 'string' } }, required: ['email'] } }, description: 'Optional Cc recipients (an introduction: the second person).' },
        bcc: { ...{ type: 'array', items: { type: 'object', properties: { email: { type: 'string' }, name: { type: 'string' } }, required: ['email'] } }, description: 'Optional Bcc recipients - e.g. the tracking address.' },
        reply_to_message_id: { type: 'string', description: REPLY_ID_DESC },
        resend_ok: { type: 'boolean', description: RESEND_OK_DESC },
        kind: { type: 'string', enum: ['weekly', 'intro', 'email'], description: 'weekly | intro | email' },
        client: { type: 'string', description: 'weekly: the client it is for (name or id).' },
        send_at: { type: 'string', description: 'Optional: "2026-11-03", "2026-11-03T10:00" or a full ISO time.' },
        note: { type: 'string', description: 'weekly: the line added to the client\'s note once it goes.' },
        needs_ok: { type: 'boolean', description: 'true = the coach has not read it yet: it waits for his OK and never sends until approved.' },
      },
      required: ['to', 'subject', 'html_body'],
    },
    run: runScheduleEmail,
  },
  {
    name: 'wingguy_scheduled_emails',
    description:
      'COACH-ONLY. The queue of emails scheduled with wingguy_schedule_email - "what\'s scheduled?", "move Rick\'s to Thursday", "cancel #12", "send the held one anyway", "I\'m away from 15 Nov to 6 Dec", "I\'m back". action=list (default): NEEDS YOUR OK first, then held ones (with why), then what is scheduled (Brisbane times), then what went in the last 7 days. show (id) - one email in full, as it will arrive. approve (id) - a NEEDS YOUR OK one may now go at its time; only when the coach says so. edit (id + subject and/or html_body) - his own words, checked like a draft. The coach also sees and manages all of this on the Scheduled page of his portal. cancel (id) - it will not go. move (id + send_at) - a new time, checked again before it goes. send_now (id) - send it now; use for a HELD one only after the coach has read why it was held and says go. away (from + until, YYYY-MM-DD, the last day away) - introductions wait until the first Tuesday after; weekly emails still go; a daily summary still reaches the coach. back - away off. A summary email reaches the coach at 5pm Brisbane on any day something went, was held or got a reply.',
    zodSchema: {
      action: z.enum(['list', 'show', 'approve', 'edit', 'cancel', 'move', 'send_now', 'away', 'back']).optional().describe('list (default) | show | approve | edit | cancel | move | send_now | away | back'),
      subject: z.string().optional().describe('edit: the new subject'),
      html_body: z.string().optional().describe('edit: the new body, as HTML'),
      id: z.number().optional().describe('cancel / move / send_now: the #number from the list'),
      send_at: z.string().optional().describe('move: "2026-11-03", "2026-11-03T10:00" (their time) or a full ISO time'),
      from: z.string().optional().describe('away: first day away, YYYY-MM-DD'),
      until: z.string().optional().describe('away: last day away, YYYY-MM-DD'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'show', 'approve', 'edit', 'cancel', 'move', 'send_now', 'away', 'back'] },
        subject: { type: 'string', description: 'edit: the new subject' },
        html_body: { type: 'string', description: 'edit: the new body, as HTML' },
        id: { type: 'number', description: 'the #number from the list' },
        send_at: { type: 'string', description: 'move: the new time' },
        from: { type: 'string', description: 'away: first day away, YYYY-MM-DD' },
        until: { type: 'string', description: 'away: last day away, YYYY-MM-DD' },
      },
      required: [],
    },
    run: runScheduledEmails,
  },
  {
    name: 'wingguy_find_message',
    description:
      'Search recent messages in the coach\'s own mailbox and return message ids — the lookup step before drafting a threaded reply with wingguy_create_draft. Give the sender\'s email (from) and/or a subject; returns messageId + threadId + snippet, newest first. Read-only, works on any mailbox provider (Gmail, Outlook, IMAP).',
    zodSchema: {
      from: z.string().optional().describe('Sender email address to match, e.g. the lead being replied to.'),
      subject: z.string().optional().describe('Subject line to match.'),
      thread_id: z.string().optional().describe('Nylas thread id — list the messages on one known thread.'),
      limit: z.number().optional().describe('Max results (default 5, max 20).'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Sender email address to match, e.g. the lead being replied to.' },
        subject: { type: 'string', description: 'Subject line to match.' },
        thread_id: { type: 'string', description: 'Nylas thread id — list the messages on one known thread.' },
        limit: { type: 'number', description: 'Max results (default 5, max 20).' },
      },
      required: [],
    },
    run: runFindMessage,
  },
  {
    name: 'wingguy_lead_history',
    description:
      'Which asset-library LINKS has this lead already been sent? NOT a record of the emails - it cannot tell you whether anything has gone to them or when; for that call wingguy_lead_correspondence, which reads the mailbox. Reads the asset ledger (written by wingguy_create_draft at draft time — no mailbox access) and lists every asset-library link already drafted to a lead, with dates and subjects. THE CHECK BEHIND THE ASSET-USAGE GATES: call it before composing an email that includes an asset link, or when the human asks "have I sent them X yet?". Ledger starts 2026-07-16 — sends before that are not in it.',
    zodSchema: {
      lead_email: z.string().describe('The lead\'s email address.'),
      limit: z.number().optional().describe('Max entries (default 50, max 200).'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        lead_email: { type: 'string', description: 'The lead\'s email address.' },
        limit: { type: 'number', description: 'Max entries (default 50, max 200).' },
      },
      required: ['lead_email'],
    },
    run: runLeadHistory,
  },
  {
    name: 'wingguy_lead_replied_since',
    description:
      'Has this lead REPLIED by email since a given date? Checks the coach\'s own mailbox (Gmail, Outlook, IMAP/Zoho alike) for inbound messages FROM the lead after since_iso, and answers YES with the last inbound message (date, subject, messageId for a threaded reply) or NO. Use before follow-ups: "did they ever come back to me?", "any reply since the call?". Narrow by design — one lead, one question; it is not a mailbox search.',
    zodSchema: {
      lead_email: z.string().describe('The lead\'s email address (the sender to look for).'),
      since_iso: z.string().describe('ISO 8601 date/time — count only messages received AFTER this, e.g. "2026-06-01".'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        lead_email: { type: 'string', description: 'The lead\'s email address (the sender to look for).' },
        since_iso: { type: 'string', description: 'ISO 8601 date/time — count only messages received AFTER this, e.g. "2026-06-01".' },
      },
      required: ['lead_email', 'since_iso'],
    },
    run: runLeadRepliedSince,
  },
  {
    name: 'wingguy_read_message',
    description:
      'Read ONE email in full from the coach\'s own mailbox (Gmail, Outlook, IMAP/Zoho alike): from/to/date/subject + the body as readable text. Use when the human says "read me their reply" / "what did that email say" — get the message_id from wingguy_find_message, wingguy_lead_correspondence, or wingguy_lead_replied_since first. Read-only; long bodies are truncated.',
    zodSchema: {
      message_id: z.string().describe('The Nylas message id to read (from wingguy_find_message / wingguy_lead_correspondence).'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: 'The Nylas message id to read (from wingguy_find_message / wingguy_lead_correspondence).' },
      },
      required: ['message_id'],
    },
    run: runReadMessage,
  },
  {
    name: 'wingguy_lead_correspondence',
    description:
      'List the recent email correspondence with ONE person, BOTH directions (their messages and the coach\'s), newest first — date, subject, snippet, direction, messageId. Use for "show me my emails with X" / "where did we leave things with X". THE CHECK before suggesting or drafting any email to a person, and before ever saying nothing has gone to them or they have not replied - it includes mail sent from the mailbox itself, outside Wingguy. Works on any provider via the coach\'s own Nylas grant. Person-scoped by design — it is not a mailbox keyword search. Follow up with wingguy_read_message (full body) or wingguy_create_draft reply_to_message_id (threaded reply).',
    zodSchema: {
      lead_email: z.string().describe('The person\'s email address (matches from/to/cc/bcc).'),
      since_iso: z.string().optional().describe('Optional ISO 8601 date — only messages received after this.'),
      limit: z.number().optional().describe('Max messages (default 10, max 20).'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        lead_email: { type: 'string', description: 'The person\'s email address (matches from/to/cc/bcc).' },
        since_iso: { type: 'string', description: 'Optional ISO 8601 date — only messages received after this.' },
        limit: { type: 'number', description: 'Max messages (default 10, max 20).' },
      },
      required: ['lead_email'],
    },
    run: runLeadCorrespondence,
  },
  {
    name: 'wingguy_followup_sweep',
    description:
      'LIVE follow-up sweep — the SLOW fallback (~2 min). For "show me my follow-ups" prefer wingguy_followup_brief (instant, pre-triaged, drafts pre-written); use this only when no prepared brief exists or the human explicitly wants a raw live rebuild. Rebuilds the list LIVE every call (nothing stored — a stored follow-up list rots) from the coach\'s own mailbox (~90-day window in ONE read) merged with each lead\'s FULL LinkedIn history (Notes) and the gates on the lead record. Returns a ranked, capped plain-text list: REPLY OWED (they replied, ball\'s in your court) → DEFERRAL DUE (a date they named has arrived) → WENT QUIET (you messaged last, 14d+ silent — OPEN-ENDED, freshest first: a quiet lead never times out of view; only a reply, a Reconnect On park, or Cease FUP removes them). Cease FUP / On-Series suppress the WENT QUIET (cadence) nudge only — a reply or a due deferral still surfaces. Use for "show me what I need to follow up", or "who\'s waiting". Read-only. Reply-owed is thread-aware: only messages on a genuine 1:1 thread (you + the lead) count, so introductions you broker never manufacture phantom follow-ups; and already-booked leads are cross-checked against the calendar and dropped.',
    zodSchema: {
      window_days: z.number().optional().describe('How far back to read MAIL (default and effective max 90; min 7). LinkedIn history is always read full-depth regardless.'),
      limit: z.number().optional().describe('Max items to show (default 5 — the tight brief; pass a big number like 100 for "show all").'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        window_days: { type: 'number', description: 'How far back to read MAIL (default and effective max 90; min 7). LinkedIn history is always read full-depth regardless.' },
        limit: { type: 'number', description: 'Max items to show (default 5 — the tight brief; pass a big number like 100 for "show all").' },
      },
      required: [],
    },
    run: runFollowupSweep,
  },
  {
    name: 'wingguy_set_reconnect',
    description:
      'Stamp (or clear) a lead\'s reconnect date — the "ping them ~this date" promise. Use it when a lead defers to a specific time ("I\'m away, back mid-August, chat then" / "circle back next quarter"): once you and the human agree the date, call this to write it. The follow-up sweep then surfaces that lead at the TOP of the brief (DEFERRAL DUE tier) the day the date arrives, and PARKS them from "went quiet" nudges until then — so a named promise lands on its day instead of getting lost. EXCEPTION: a real upcoming calendar booking with the lead silences even a due stamp (nothing is owed while a meeting is locked in); the stamp is kept, and surfaces once the booking is cancelled or has passed. Find the lead by lead_email (preferred) or lead_name. Pass reconnect_on as an ISO date (YYYY-MM-DD); OMIT it (or pass empty) to CLEAR a reconnect date. PROPOSE-THEN-CONFIRM: agree the date with the human first, then call this — it writes immediately. Writes ONLY the engine\'s dedicated Reconnect On field (never the legacy Follow-Up Date).',
    zodSchema: {
      lead_email: z.string().optional().describe('The lead\'s email address (preferred — unambiguous).'),
      lead_name: z.string().optional().describe('The lead\'s name (first, or "First Last") — used if no email. Matched as a case-insensitive substring; if several leads match you\'ll be asked which.'),
      reconnect_on: z.string().optional().describe('The reconnect date as ISO YYYY-MM-DD (e.g. "2026-08-15"). Resolve vague phrases like "mid-August" to a concrete date before calling. Omit or pass empty to CLEAR the date (un-park the lead).'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        lead_email: { type: 'string', description: 'The lead\'s email address (preferred — unambiguous).' },
        lead_name: { type: 'string', description: 'The lead\'s name (first, or "First Last") — used if no email. Matched as a case-insensitive substring; if several leads match you\'ll be asked which.' },
        reconnect_on: { type: 'string', description: 'The reconnect date as ISO YYYY-MM-DD (e.g. "2026-08-15"). Resolve vague phrases like "mid-August" to a concrete date before calling. Omit or pass empty to CLEAR the date (un-park the lead).' },
      },
      required: [],
    },
    run: runSetReconnect,
  },
  {
    name: 'wingguy_cease_followups',
    description:
      'Permanently DROP a lead from timed follow-ups ("drop X", "take X off the list for good", "stop chasing X") — sets the lead\'s Cease FUP flag and clears any reconnect stamp. NOTHING IS SENT. Confirm intent first when ambiguous: "off the list forever" = this; "not now, later" = park via wingguy_set_reconnect instead; "handled it" (backlog) = wingguy_backlog action done/skip. Honest behavior note: ceasing silences the timers AND waives anything they were owed at that moment (the open thread you chose not to answer) — but if the person personally sends a NEW message after the cease, that still surfaces (a reply is a reply). Pass cease=false to re-open a previously dropped lead.',
    zodSchema: {
      lead_email: z.string().optional().describe('The lead\'s email (preferred — unambiguous).'),
      lead_name: z.string().optional().describe('The lead\'s name if no email; substring match, asks on multiple hits.'),
      cease: z.boolean().optional().describe('Default true (drop). false = re-open (clear the flag).'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        lead_email: { type: 'string', description: 'The lead\'s email (preferred — unambiguous).' },
        lead_name: { type: 'string', description: 'The lead\'s name if no email; substring match, asks on multiple hits.' },
        cease: { type: 'boolean', description: 'Default true (drop). false = re-open (clear the flag).' },
      },
      required: [],
    },
    run: runCeaseFollowups,
  },
  {
    name: 'wingguy_followup_brief',
    description:
      'The PREPARED daily store BEHIND the action queue — for follow-up requests call wingguy_queue FIRST (the human wants action, not status). Call THIS for: a today-person\'s full detail (jog + draft text + push parameters — draft is IN the brief: show it, let the human tweak in chat, and ONLY on approval push via wingguy_create_draft with the entry\'s to/subject/reply_to_message_id; LinkedIn people get paste-ready text), recommended parks (stamp via wingguy_set_reconnect ONLY on the human\'s confirm) and recommended drops (cease via wingguy_cease_followups ONLY on the human\'s confirm — a drop recommendation is advice, never a done deed), or when the human EXPLICITLY asks for status ("what\'s parked?", "was X checked?", "when was the brief built?") — the diagnostics/checked-clear tail answers those instantly. If it reports STALE or missing, offer wingguy_prepare_brief (background rebuild). wingguy_followup_sweep = live fallback only.',
    zodSchema: {},
    jsonSchema: { type: 'object', properties: {}, required: [] },
    run: runFollowupBriefRead,
  },
  {
    name: 'wingguy_prepare_brief',
    description:
      'Rebuild the prepared follow-up brief IN THE BACKGROUND (~2-3 min) and return immediately — the human never waits on it. Use when the human says "refresh my follow-ups" / "rebuild the brief", when wingguy_followup_brief reports stale/missing, or after a batch of actions has made the brief outdated. It re-runs the sweep, reads each top person\'s recent messages, triages them, and pre-writes the reply drafts. Tell the human it\'s preparing and they can ask for the brief in a couple of minutes — do not poll.',
    zodSchema: {},
    jsonSchema: { type: 'object', properties: {}, required: [] },
    run: runPrepareBrief,
  },
  {
    name: 'wingguy_queue',
    description:
      'THE ACTION QUEUE — THE FIRST CALL for "show me my follow-ups" / "what\'s due" / "who do I owe" / "who has gone quiet?". NOT "prep me for today\'s meetings" — that is diary prep (wingguy_list_events + wingguy_dossier per attendee), a different job the coach asks for every morning; never hijack it with this queue. ONE ranked, pageable to-do list (ten per page), every line an ACTION waiting for a yes WITH the person\'s "who:" memory-jog attached (relay it — the human should never have to ask who someone is): today\'s due items first (drafts ready / recommended drops / recommended parks / needs-eyes — every verdict is a RECOMMENDATION with its reasoning line: relay the advice, act ONLY on the human\'s explicit confirmation, never automatically), then backlog reopens (drafts ready), then backlog parks. Fast (~2-4s) — merges the prepared stores at serve time, then re-checks the LIVE world (Cease FUP, Reconnect On stamps, upcoming bookings, and messages the coach has SENT since the stores were built — LinkedIn via the lead\'s Notes, email via the mailbox) so a stale store entry never surfaces: someone the coach already replied to drops off without waiting for the overnight rebuild. Work it top-down: name a person → serve their jog + draft (from wingguy_followup_brief for today\'s people, wingguy_backlog name=... for backlog people; DEEP memory — "any emails? how did the call go? what did we agree?" — comes INSTANTLY from wingguy_dossier) → tweak → push/copy on approval → they drop off. "Next ten" = page 2, 3… DELIBERATELY ABSENT (pure action, no status): parked-until-date people (they surface on their day), nothing-owed people, anything already done — relay status info ONLY if the human explicitly asks ("what\'s parked?", "was X checked?").',
    zodSchema: {
      page: z.number().optional().describe('Page number, 10 per page (default 1). "next ten" = the next page.'),
    },
    jsonSchema: {
      type: 'object',
      properties: { page: { type: 'number', description: 'Page number, 10 per page (default 1). "next ten" = the next page.' } },
      required: [],
    },
    run: runQueue,
  },
  {
    name: 'wingguy_dossier',
    description:
      'THE INSTANT MEMORY behind every queue person AND every meeting attendee — call this for "remind me about X", "jog X", "any emails from X?", "how did the call with X go?", "what did we agree?", and for EACH attendee during "prep me for today\'s meetings". Returns the PRE-BUILT dossier (no waiting): WHY YOU\'RE MEETING (how the meeting came about and what they said they wanted — the answer to "what is this call even about?" on a FIRST call), a full written RECAP of each of the last two calls (what it was for, what was actually said, personal detail, how it was left — the answer to "what happened last time?" on a SECOND call; relay the most recent one IN FULL when prepping, never compressed to a line), PERSONAL detail worth opening with, where the relationship actually stands, commitments each side made, suggested next move, meeting summaries from the transcript store, the full dated timeline (emails incl. calendar accepts/declines, LinkedIn messages), and the EMAIL RECORD read from the mailbox itself at build time: every email sent to this person (all their known addresses) with EVERY LINK in the body written out - so "did the links actually go out?" is answered by the payload; NEVER hand that check back to the human and never call the correspondence tools to re-verify it - plus the most recent outbound IN FULL (often carries the natural opening line for the call), commitments each way with whether they appear honoured, deferrals in the sender\'s own words, promised introductions, and an index of their replies. Everything under the dossier\'s [DEPTH] marker is for follow-up questions ("more on Steve"), not the morning brief — close each attendee with that offer instead of relaying the archive. Rebuilt automatically whenever the person\'s thread changes. When the prepared store has nothing, it falls back AUTOMATICALLY to a live mini-dossier built from the CRM record (LinkedIn thread, status, meetings) — so a miss means the person truly is not in the CRM, not merely outside the queue. Pass email too when you have one (e.g. from a calendar invite) — matching is surer and reaches Alt Emails.',
    zodSchema: {
      name: z.string().describe('The person\'s name (or part of it).'),
      email: z.string().optional().describe('An email known for this person (e.g. from the calendar invite) — sharpens the lookup; matches the record\'s Email AND Alt Emails.'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The person\'s name (or part of it).' },
        email: { type: 'string', description: 'An email known for this person (e.g. from the calendar invite) — sharpens the lookup; matches the record\'s Email AND Alt Emails.' },
      },
      required: ['name'],
    },
    run: runDossier,
  },
  {
    name: 'wingguy_backlog',
    description:
      'The BACKLOG WORKLIST — the one-time reckoning of neglected follow-ups (threads quiet 6 weeks to 12 months), pre-triaged into reopen (re-opening DRAFTS pre-written — email push-ready or LinkedIn paste-ready) / park (a date to stamp) / writeoff. Separate from the daily brief. Use when the human says "show my backlog", "give me the draft for [name]", "what\'s left on the old list". No args = summary + the next few reopens. name = that person\'s full entry (jog + draft + push params). action done|skip (with name) = mark them dealt with so the list shrinks. Instant — everything was pre-computed by the audit. Serve drafts for tweaking in chat; push email drafts via wingguy_create_draft ONLY on explicit approval; parks are stamped via wingguy_set_reconnect.',
    zodSchema: {
      name: z.string().optional().describe('A person\'s name (or part of it) — returns their full entry with the draft.'),
      action: z.enum(['done', 'skip']).optional().describe('With name: mark that person dealt with (done) or deliberately passed over (skip).'),
    },
    jsonSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'A person\'s name (or part of it) — returns their full entry with the draft.' },
        action: { type: 'string', enum: ['done', 'skip'], description: 'With name: mark that person dealt with (done) or deliberately passed over (skip).' },
      },
      required: [],
    },
    run: runBacklogTool,
  },
];

// Authoritative crib appended to the queue (and the brief's routing note) so ANY conversation —
// including one whose pinned tool list predates a tool — knows what the controls are. Born
// 2026-07-24: a chat confidently told Guy "there's no way to express 'don't chase unless they
// reply'" while wingguy_cease_followups sat deployed, then invented a LinkedIn blindness the
// sweep doesn't have. The fix is the ROUTING-NOTE trick: put the truth in the output itself.
const LEVERS_NOTE =
  '[THE LEVERS — authoritative; never tell the human a control is missing without checking this list: ' +
  'wingguy_cease_followups = drop a person WITHOUT sending anything (all timers silenced permanently and anything they were owed at that moment is waived; a NEW message from them after the drop still surfaces — this IS "don\'t chase unless they reply") · ' +
  'wingguy_set_reconnect = park until a date (fires as due that day; clearable) · ' +
  'wingguy_backlog name+done/skip = tick off a backlog item · ' +
  'wingguy_dossier name = instant memory jog + ready draft. ' +
  'LinkedIn: the sweep DOES see LinkedIn — LinkedHelper syncs each thread into the lead\'s Notes, so a message the human sends there counts as their last outbound once synced (minutes-to-hours lag), and a LinkedIn reply surfaces them even when ceased. ' +
  'PRESENTATION RULE: whenever you show a draft (first time OR re-shown from earlier in the chat), ALWAYS put the person\'s LinkedIn profile link right beside it — the human clicks straight into LinkedIn and pastes. The URL is in the queue\'s linked name, the dossier, and the backlog entry; if you don\'t have it in context, pull wingguy_dossier for the person. ' +
  'DRAFTS: every actionable person\'s overnight dossier (wingguy_dossier) carries a ready guidance draft or an explicit let-it-rest note — NEVER tell the human no draft was pre-written without pulling the dossier first.]';

/**
 * The unified QUEUE: everything actionable RIGHT NOW, one ranked pageable list (Guy 2026-07-23:
 * "a list of people in priority order, one line each, top ten, next ten — that I can start
 * actioning straight away"). Merges, at serve time (both stores are instant PG reads):
 *   1. today's brief items needing action (replies-ready, park-proposals, needs-eyes)
 *   2. the backlog reopens (pre-written drafts), then backlog parks
 * Parked-until-date people are deliberately NOT here (they surface on their day); writeoffs and
 * checked-clears are not here (nothing owed). The morning brief = the pulse; this = the grind.
 */
/**
 * Live gate re-check at queue serve time (Sam Noble / Nita / Mirko leak, 2026-07-28): the backlog
 * worklist is a build-time snapshot and the brief can be ~26h old, so a cease, a reconnect stamp,
 * or a booking made AFTER either store was built still surfaced — and every false positive teaches
 * the human the list can't be trusted. One Airtable read (only the queue's own leads) + one
 * calendar forward read, in parallel; each independently best-effort — a failed check serves that
 * dimension unfiltered rather than breaking the queue. Semantics mirror classifyLead + the sweep's
 * calendar cross-check, not new policy:
 *   - Cease FUP silences cadence-shaped items only (all backlog items + today tier 'cadence');
 *     a reply owed still surfaces (a reply is a reply).
 *   - A Reconnect On stamp: ANY stamp removes a backlog item (a stamped person is the deferral
 *     engine's, not the backlog's — same as the audit's own build-time gate); a FUTURE stamp also
 *     removes today items whatever their stored tier (park means park, the Marianne rule — the
 *     stamp may have been rewritten since the store was built, so the LIVE field decides).
 *   - An upcoming non-declined booking removes everything, due stamps included (the Rosh Java
 *     rule, Guy 2026-07-29) — the stamp survives and surfaces once the booking passes.
 *   - ALREADY MESSAGED (Guy 2026-07-29: JB + Anthony still listed after he'd replied to both):
 *     if the coach's own message is the thread's last word AND it landed on/after the day the
 *     store was built — LinkedIn read from the lead's Notes (LinkedHelper sync), email from a
 *     live mailbox read since the oldest store build — the store's view is outdated; drop it.
 */
// See the mail-window clamp inside applyLiveQueueGates for why these exist (2026-08-15).
const QUEUE_MAIL_LOOKBACK_DAYS = 7;
const queueMailCache = new Map(); // tenant -> { at, afterSec, mail }
// The page never waits on the mailbox (Guy, 11 Dec 2026). That day his Today page sat for 3 to 9
// minutes on this one read - the mail service was slow and nothing here gave up - and two loads
// side by side each ran their own. Now: a read under 5 minutes old is used as is; otherwise ONE
// read per tenant runs, the page waits QUEUE_MAIL_WAIT_MS for it, and if it is not back the page
// is served from the last read (up to QUEUE_MAIL_STALE_MAX_MS old) or without the email half of
// the already-messaged check. The read carries on behind the scenes and the next load has it.
// Cost of a slow mailbox: someone emailed in the last few minutes can stay on the list for one
// more load - never a page that does not arrive.
const QUEUE_MAIL_FRESH_MS = 5 * 60 * 1000;
const QUEUE_MAIL_WAIT_MS = 12 * 1000;
const QUEUE_MAIL_WAIT_WITH_LAST_MS = 3 * 1000; // an earlier read is in hand: give the new one a moment, no more
const QUEUE_MAIL_STALE_MAX_MS = 12 * 60 * 60 * 1000;
const queueMailInflight = new Map(); // tenant -> Promise of the read in progress

function refreshQueueMail(coach, tenant, afterSec, read = (c, o) => mailProvider.listRecent(c, o)) {
  const running = queueMailInflight.get(tenant);
  if (running) return running;
  const started = Date.now();
  const p = (async () => {
    try {
      // Who / when / which thread is all computeMailSignals reads - no message text, 250 at a time.
      // With an earlier read in hand, only what has arrived SINCE is fetched (an hour's overlap)
      // and added to it: headers-only, Guy's full week still took 39 seconds that day, and the
      // week has not changed - only the last few minutes have.
      const last = queueMailCache.get(tenant);
      const topUp = !!last && last.mail && last.mail.ok && last.afterSec <= afterSec + 3600 && Date.now() - last.at < QUEUE_MAIL_STALE_MAX_MS;
      const startedSec = Math.floor(started / 1000);
      let mail = await read(coach, { after: topUp ? Math.floor(last.at / 1000) - 3600 : afterSec, max: 1000, pageSize: 250, metaOnly: true });
      if (topUp && mail && mail.ok) {
        const byId = new Map();
        for (const m of [...(last.mail.messages || []), ...(mail.messages || [])]) {
          if (!m) continue;
          const t = m.date ? new Date(m.date).getTime() / 1000 : NaN;
          if (!Number.isNaN(t) && t < afterSec) continue; // slid out of the window
          byId.set(m.id || `${m.threadId}|${m.date}`, m);
        }
        mail = { ...mail, messages: [...byId.values()], toppedUp: (mail.messages || []).length };
      }
      const ms = Date.now() - started;
      // at = when the read STARTED, so the next top-up overlaps anything that arrived during it.
      if (mail && mail.ok) queueMailCache.set(tenant, { at: startedSec * 1000, afterSec: topUp ? Math.min(last.afterSec, afterSec) : afterSec, mail });
      // One line per real read. "usable" = carries a sender, a date and a thread - what the
      // already-messaged check needs; a drop there means the provider's reply changed shape.
      const msgs = (mail && mail.ok && mail.messages) || [];
      const usable = msgs.filter((m) => m && m.fromEmail && m.date && m.threadId).length;
      console[ms > QUEUE_MAIL_WAIT_MS ? 'warn' : 'log'](`[queue-timing] ${tenant} mailbox read ${ms}ms, ${mail && mail.ok ? `${msgs.length} messages (${usable} usable)${mail.toppedUp !== undefined ? `, top-up of ${mail.toppedUp}` : ', full read'}${mail.truncated ? ', more not read' : ''}` : `failed: ${mail && mail.error}`}`);
      return mail || { ok: false, error: 'no result' };
    } catch (e) {
      console.warn(`[queue-timing] ${tenant} mailbox read failed after ${Date.now() - started}ms: ${e.message}`);
      return { ok: false, error: e.message };
    } finally {
      queueMailInflight.delete(tenant);
    }
  })();
  queueMailInflight.set(tenant, p);
  return p;
}

/** The mailbox for the queue's already-messaged check: { mail, source } where source is
 *  'fresh' (read under 5 min ago) | 'live' (read now, in time) | 'stale' (last read, the new one
 *  is still running) | 'skipped' (nothing to serve yet). mail is null only when skipped. */
async function queueMailFor(coach, tenant, afterSec, { read, waitMs = QUEUE_MAIL_WAIT_MS, waitWithLastMs = QUEUE_MAIL_WAIT_WITH_LAST_MS } = {}) {
  const cached = queueMailCache.get(tenant);
  // A read that starts no later than this one needs covers the window; it only lacks the newest mail.
  const covers = !!cached && cached.afterSec <= afterSec + 3600;
  const age = cached ? Date.now() - cached.at : Infinity;
  if (covers && age < QUEUE_MAIL_FRESH_MS) return { mail: cached.mail, source: 'fresh' };
  const refresh = refreshQueueMail(coach, tenant, afterSec, read);
  let timer;
  const haveLast = covers && age < QUEUE_MAIL_STALE_MAX_MS;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), haveLast ? Math.min(waitMs, waitWithLastMs) : waitMs); });
  const mail = await Promise.race([refresh, late]);
  clearTimeout(timer);
  if (mail) return { mail, source: 'live' };
  if (haveLast) return { mail: cached.mail, source: 'stale' };
  return { mail: null, source: 'skipped' };
}

async function applyLiveQueueGates(items, tenant) {
  // suppressed.items names WHO was dropped and why — the counts alone made a silently vanished
  // top-of-queue person unexplainable (the Kay Ridge case, 2026-08-15). Chat keeps relaying only
  // the aggregate; the Follow-Ups screen shows the names on request.
  const out = { items, suppressed: { booked: 0, ceased: 0, parked: 0, messaged: 0, items: [] }, timing: {} };
  const drop = (it, reason) => { out.suppressed[reason]++; out.suppressed.items.push({ name: it.name, reason }); };
  try {
    const clientService = require('./clientService');
    const coach = await clientService.getClientById(tenant);
    if (!coach || !coach.airtableBaseId) return out;

    // Coach's civil "today" as UTC midnight — same day-boundary convention as the sweep.
    let todayMidMs;
    try {
      const { DateTime } = require('luxon');
      const local = DateTime.fromMillis(Date.now(), { zone: coach.timezone || 'UTC' });
      if (!local.isValid) throw new Error('invalid zone');
      todayMidMs = Date.UTC(local.year, local.month - 1, local.day);
    } catch (_) {
      const td = new Date();
      todayMidMs = Date.UTC(td.getUTCFullYear(), td.getUTCMonth(), td.getUTCDate());
    }

    const gatePromise = (async () => {
      const base = clientService.getClientBase(coach.airtableBaseId);
      const esc = (s) => String(s).replace(/"/g, '\\"');
      const clauses = [];
      for (const it of items) {
        if (it.recId) clauses.push(`RECORD_ID() = "${esc(it.recId)}"`);
        else if (it.email) clauses.push(`LOWER({Email}) = "${esc(String(it.email).toLowerCase())}"`);
      }
      if (!clauses.length) return null;
      const formula = `OR(${clauses.join(', ')})`;
      // Rolled-out-over-time fields degrade richest-first (same pattern as the sweep's lead read).
      // Notes + First Name ride along for the already-messaged check (the LinkedIn thread lives
      // in Notes; First Name tells inbound from outbound on its lines).
      const GATE_ATTEMPTS = [
        ['Email', 'Cease FUP', 'Reconnect On', 'Cease FUP At', 'Notes', 'First Name'],
        ['Email', 'Cease FUP', 'Reconnect On', 'Notes', 'First Name'],
        ['Email', 'Cease FUP', 'Notes', 'First Name'],
      ];
      let recs;
      for (let i = 0; i < GATE_ATTEMPTS.length; i++) {
        try {
          recs = await base('Leads').select({ filterByFormula: formula, fields: GATE_ATTEMPTS[i] }).all();
          break;
        } catch (e) {
          const unknownField = /Reconnect On|Cease FUP At|UNKNOWN_FIELD_NAME|422|INVALID|Unknown field/i.test(e.message);
          if (!unknownField || i === GATE_ATTEMPTS.length - 1) throw e;
        }
      }
      const gates = new Map(); // keyed by recId AND email — queue items may carry either
      for (const r of recs) {
        const f = r.fields || {};
        const dt = f['Reconnect On'] ? Date.parse(f['Reconnect On']) : NaN;
        const g = {
          cease: selectName(f['Cease FUP']) === 'Yes',
          ceaseAtMs: f['Cease FUP At'] ? Date.parse(f['Cease FUP At']) || null : null,
          reconnectAny: !!f['Reconnect On'],
          reconnectFuture: !Number.isNaN(dt) && dt > todayMidMs,
          liLast: parseLinkedInLast(f['Notes'], f['First Name']), // {ms, inbound} of the thread's last word, or null
        };
        gates.set(r.id, g);
        const em = String(f['Email'] || '').trim().toLowerCase();
        if (em) gates.set(em, g);
      }
      return gates;
    })();

    const calPromise = (async () => {
      const wingguyCalendar = require('./wingguyCalendar');
      const fmt = (ms) => new Date(ms).toISOString().slice(0, 10);
      const cal = await wingguyCalendar.listEventsForCoach(tenant, { date: fmt(todayMidMs), endDate: fmt(todayMidMs + CAL_LOOKAHEAD_DAYS * MS_DAY) });
      if (!cal || !cal.ok || !Array.isArray(cal.events)) return null;
      const bookedEmails = new Set();
      const titleBlobs = [];
      for (const ev of cal.events) {
        if (ev.isFree) continue;
        for (const a of (ev.attendees || [])) {
          if (!a || !a.email) continue;
          if (String(a.responseStatus || '').toLowerCase() === 'declined') continue; // declined ≠ booked
          bookedEmails.add(String(a.email).toLowerCase());
        }
        titleBlobs.push(`${ev.summary || ''} ${(ev.attendees || []).map((a) => a.displayName || '').join(' ')}`.toLowerCase());
      }
      return { bookedEmails, titleBlobs };
    })();

    // Email half of the already-messaged check: ONE mailbox read since the OLDEST store build,
    // then the same thread-aware 1:1 signals the sweep uses. The window is CLAMPED to 7 days:
    // "oldest store build" was assumed to be a few days, but the backlog worklist ages (built
    // 23 Jul, read 15 Aug = a 23-day mailbox crawl), and that read was the bulk of the queue's
    // 37-55s serve time (Guy, on the Follow-Ups screen's first morning). The trade-off is
    // explicit: an email sent to a BACKLOG person more than 7 days ago is no longer auto-dropped
    // here — the LinkedIn half (the lead's Notes) still checks full-depth, and a stale entry
    // costs one Done click rather than a minute of every load. Results are micro-cached for
    // 5 minutes per tenant: the screen and chat re-serve the queue far more often than a
    // mailbox changes materially.
    const mailPromise = (async () => {
      if (!mailProvider.hasMailbox(coach)) return null;
      const emails = new Set(items.map((i) => String(i.email || '').trim().toLowerCase()).filter(Boolean));
      if (!emails.size) return null;
      const builts = items.map((i) => (i.builtAt ? Date.parse(i.builtAt) : NaN)).filter((t) => !Number.isNaN(t));
      if (!builts.length) return null;
      const afterMs = Math.max(Math.min(...builts), Date.now() - QUEUE_MAIL_LOOKBACK_DAYS * MS_DAY);
      const afterSec = Math.floor(afterMs / 1000);
      const { mail, source } = await queueMailFor(coach, tenant, afterSec);
      out.timing.mailSource = source;
      if (!mail || !mail.ok) return null;
      return computeMailSignals(mail.messages, emails);
    })();

    // How long each live check took - the 11 Dec 2026 slow page could not be pinned to a step
    // because nothing recorded this.
    const t0 = Date.now();
    const timed = (key, p) => p.finally(() => { out.timing[key] = Date.now() - t0; });
    const [gateRes, calRes, mailRes] = await Promise.allSettled([timed('crm', gatePromise), timed('calendar', calPromise), timed('mail', mailPromise)]);
    if (gateRes.status === 'rejected') console.warn(`[wingguyMailMcp] queue gate re-check skipped: ${gateRes.reason && gateRes.reason.message}`);
    if (calRes.status === 'rejected') console.warn(`[wingguyMailMcp] queue booking re-check skipped: ${calRes.reason && calRes.reason.message}`);
    if (mailRes.status === 'rejected') console.warn(`[wingguyMailMcp] queue sent-mail re-check skipped: ${mailRes.reason && mailRes.reason.message}`);
    const gates = gateRes.status === 'fulfilled' ? gateRes.value : null;
    const booked = calRes.status === 'fulfilled' ? calRes.value : null;
    const mailSig = mailRes.status === 'fulfilled' ? mailRes.value : null;
    if (!gates && !booked && !mailSig) return out;

    // A store-build ISO → the coach's civil date of that moment, as UTC midnight — comparable
    // with the date-only stamps parseLinkedInLast reads off Notes lines.
    const civilDayMs = (iso) => {
      const t = Date.parse(iso);
      if (Number.isNaN(t)) return null;
      try {
        const { DateTime } = require('luxon');
        const local = DateTime.fromMillis(t, { zone: coach.timezone || 'UTC' });
        if (!local.isValid) throw new Error('invalid zone');
        return Date.UTC(local.year, local.month - 1, local.day);
      } catch (_) {
        const d = new Date(t);
        return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
      }
    };

    out.items = items.filter((it) => {
      const cadenceShaped = it.src === 'backlog' || it.tier === 'cadence';
      const g = (gates && (gates.get(it.recId) || (it.email && gates.get(String(it.email).toLowerCase())))) || null;
      if (g) {
        if (g.cease) {
          // Cadence-shaped items are always silenced by a cease. With a recorded cease MOMENT,
          // anything the store computed BEFORE that moment is waived too — the human saw what was
          // owed and chose to drop the person anyway (the Matthew Murray case, 2026-07-28). Only
          // an item built AFTER the cease (i.e. from a newer inbound) survives.
          const waived = g.ceaseAtMs && it.builtAt && Date.parse(it.builtAt) <= g.ceaseAtMs;
          if (cadenceShaped || waived) { drop(it, 'ceased'); return false; }
        }
        // A FUTURE stamp drops the item regardless of its STORED tier — the tier is build-time
        // truth and the stamp may have been (re)written since (Ashley, observed live 2026-07-28:
        // stored tier 'deferral' from an old due stamp kept her surfacing after she was re-parked
        // to Friday). Park means park, judged on what the field says NOW.
        if ((it.src === 'backlog' && g.reconnectAny) ||
            (it.src === 'today' && g.reconnectFuture)) {
          drop(it, 'parked'); return false;
        }
      }
      // ALREADY MESSAGED since the store was built (Guy 2026-07-29: he'd replied to JB + Anthony
      // on LinkedIn, both still listed). If the coach's own message is the thread's last word and
      // it landed ON/AFTER the day the item's store was built, the store's view is outdated —
      // nothing here was owed any more the moment the human hit send. LinkedIn is date-granular
      // (Notes lines carry civil dates, so a same-day outbound can't be older than the build);
      // email compares real timestamps. LinkedHelper's minutes-to-hours sync lag is the only wait.
      // An unbooked yes is exempt (2026-09-14): what is owed there is a BOOKING, not a message —
      // "invite on its way" without the invite must not hide the row. Only the calendar clears it.
      const builtMs = it.builtAt && !it.unbooked ? Date.parse(it.builtAt) : null;
      if (builtMs != null) {
        const buildDay = civilDayMs(it.builtAt);
        if (g && g.liLast && !g.liLast.inbound && buildDay != null && g.liLast.ms >= buildDay) {
          drop(it, 'messaged'); return false;
        }
        const sig = mailSig && it.email ? mailSig.get(String(it.email).toLowerCase()) : null;
        if (sig && sig.lastOutboundMs && sig.lastOutboundMs > builtMs &&
            (!sig.lastInboundMs || sig.lastOutboundMs > sig.lastInboundMs)) {
          drop(it, 'messaged'); return false;
        }
      }
      // A real upcoming booking silences everything, due stamps included (Guy 2026-07-29, the
      // Rosh Java rule change — was "a due stamp outranks the calendar"). The stamp survives on
      // the record, so a cancelled or passed booking lets the due note surface again.
      if (booked) {
        const email = String(it.email || '').toLowerCase();
        const full = String(it.name || '').trim().toLowerCase();
        const emailHit = !!email && booked.bookedEmails.has(email);
        const nameHit = full.includes(' ') && booked.titleBlobs.some((b) => b.includes(full));
        if (emailHit || nameHit) { drop(it, 'booked'); return false; }
      }
      return true;
    });
  } catch (e) {
    console.warn(`[wingguyMailMcp] queue live re-check skipped: ${e.message}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The queue — ONE builder, every renderer (2026-08-15, the Follow-Ups screen plan).
// buildQueue() computes the structured truth; runQueue renders it as chat text and the portal
// screen serves it as JSON. The screen must never grow its own copy of this logic — two queue
// builders is how the queue and the dossier came to contradict each other on draft availability
// (the Vikas case: queue said "[draft ready]", dossier said "NO DRAFT ON PURPOSE").
// ---------------------------------------------------------------------------

/**
 * The ONE honest answer to "does this queue item carry a draft?" — pure, testable.
 *   ready:    a pre-written message exists (email draft, or a legacy stored LinkedIn paste)
 *   wg-angle: LinkedIn person — no message BY DESIGN (Guy 2026-08-01); the overnight homework
 *             is the ANGLE, the reply is written live in the thread with /wg
 *   error:    draft generation failed (the stored draftError says why)
 *   none:     nothing pre-written and no angle — the dossier holds the story (possibly a
 *             deliberate let-it-rest verdict)
 */
function deriveDraftState(it) {
  if (it && it.draftText) return 'ready';
  if (it && it.wgAngle) return 'wg-angle';
  if (it && it.draftPending) return 'pending'; // full-list brief hit its per-run draft cap — story ready, draft next run
  if (it && it.draftError) return 'error';
  return 'none';
}

/** Chat marker for a draft state. Backlog reopens only ever flagged a real draft — unchanged. */
function draftMarker(state, src) {
  if (state === 'ready') return ' [draft ready]';
  if (src === 'backlog') return '';
  if (state === 'wg-angle') return ' [LinkedIn — open the thread, type /wg]';
  if (state === 'pending') return ' [draft arrives next overnight run — ask in chat to draft now]';
  if (state === 'error') return ' [no draft — ask in chat]';
  // 'none' used to fall through to ' [draft ready]' — a lie whenever the overnight pass
  // deliberately wrote nothing (Fault B, 2026-08-15). Point at the dossier instead.
  return ' [no draft — see dossier]';
}

/**
 * Build the queue as data: merge the prepared stores, dedupe, drop screen-dismissed items, then
 * re-check the LIVE world. Returns every actionable item (renderers paginate) plus what was
 * suppressed and why.
 */
async function buildQueue(tenant = TENANT, { reconnectMore = 0 } = {}) {
  const briefStore = require('./wingguyFollowupBrief');
  const backlog = require('./wingguyBacklogAudit');
  const dismissed = require('./wingguyFollowupsDismissed');
  const items = [];
  const startedMs = Date.now();
  let lapMs = startedMs;
  const steps = {};
  const lap = (key) => { const now = Date.now(); steps[key] = now - lapMs; lapMs = now; };
  const todayIso = new Date().toISOString().slice(0, 10);
  let briefPreparedAt = null;
  let backlogCreatedAt = null;
  // Read-time guard (2026-09-12, Melissa Jarmyn): a stored park date that contradicts the advice
  // line it sits beside is dropped here too, so entries built before the guard never show a
  // wrong one-click date. Lazy require - the brief module requires this one.
  const reconciledPark = (it) => require('./wingguyFollowupBrief').reconcileParkDate(it.parkDate, it.recommendation || it.whyLine, it.name);
  try {
    const row = await briefStore.getBrief(tenant);
    const p = row && row.payload ? (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload) : null;
    briefPreparedAt = (p && p.preparedAt) || null;
    const builtAt = briefPreparedAt; // for the live re-check's cease-waiver comparison
    for (const it of ((p && p.items) || [])) {
      const draftState = deriveDraftState(it);
      if (it.verdict === 'draft') items.push({ ...it, src: 'today', kind: 'draft', builtAt, draftState });
      // Recommended drops (2026-08-29): a resolved "not now" surfaces as advice + a one-click
      // Drop — RECOMMENDATION ONLY, the cease happens when the human clicks, never before.
      else if (it.verdict === 'drop') items.push({ ...it, src: 'today', kind: 'drop', builtAt, draftState });
      // it.parked = a Reconnect On stamped under the retired 2026-08-03 auto-park rule (legacy
      // payloads only) — nothing left to action, so not queued (the live gate drops them anyway).
      // A park proposal whose date has already PASSED is not a park decision any more — their own
      // named window closed, so it serves as "reach out now" (Joe Cozzupoli, 2026-07-24).
      else if (it.verdict === 'park' && !it.parked) { const parkDate = reconciledPark(it); items.push({ ...it, parkDate, src: 'today', kind: 'park', builtAt, draftState, parkPassed: !!(parkDate && parkDate <= todayIso) }); }
      else if (it.verdict === 'attention') items.push({ ...it, src: 'today', kind: 'attention', builtAt, draftState });
    }
  } catch (_) { /* brief store down — queue still serves backlog */ }
  try {
    const row = await backlog.getWorklist(tenant);
    const p = row && row.payload ? (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload) : null;
    backlogCreatedAt = (p && p.createdAt) || null;
    const builtAt = backlogCreatedAt;
    const pend = ((p && p.items) || []).filter((i) => i.status === 'pending');
    for (const it of pend.filter((i) => i.verdict === 'reopen')) items.push({ ...it, src: 'backlog', kind: 'reopen', builtAt, draftState: deriveDraftState(it) });
    for (const it of pend.filter((i) => i.verdict === 'park')) { const parkDate = reconciledPark(it); items.push({ ...it, parkDate, src: 'backlog', kind: 'park', builtAt, draftState: deriveDraftState(it), parkPassed: !!(parkDate && parkDate <= todayIso) }); }
  } catch (_) { /* ignore */ }
  lap('stores');
  const preGateCount = items.length;
  // Dedupe by name (a person can appear in both stores — today's view wins).
  const seen = new Set();
  let deduped = items.filter((it) => { const k = it.name.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  // Screen "Done" (today items only get one this way; backlog Done is markItem). Shared store, so
  // chat and screen agree about what's handled; entries age out after 14 days.
  let dismissedCount = 0;
  if (deduped.length) {
    const done = await dismissed.listActive(tenant);
    if (done.size) {
      const before = deduped.length;
      deduped = deduped.filter((it) => !done.has(it.name.toLowerCase()));
      dismissedCount = before - deduped.length;
    }
  }
  // Never serve what the live world has already answered (see applyLiveQueueGates).
  lap('dismissed');
  const live = deduped.length ? await applyLiveQueueGates(deduped, tenant) : { items: deduped, suppressed: { booked: 0, ceased: 0, parked: 0, messaged: 0, items: [] } };
  lap('live');
  await attachStorySignals(live.items, tenant, todayIso);
  lap('story');
  // Reconnect (docs/RECONNECT-BUILD-PLAN.md, brick 4): for a client with the switch on, people quiet
  // past 90 days who are in the Reconnect pool leave THIS list for that one, so nobody shows twice.
  // Off, or on any failure, the live list comes back whole and `reconnect` is null.
  const rc = await require('./reconnectQueue').buildReconnect(tenant, live.items, { more: reconnectMore });
  // conversations / searches / learnLink: which ways in this client has, and the Learning page - the
  // Reconnect section explains the two ways and shows the search box from these (28 Nov 2026).
  lap('reconnect');
  const reconnect = rc.enabled ? { items: rc.items, waiting: rc.waiting, dailyNumber: rc.dailyNumber, moreStep: rc.moreStep, handedOver: rc.handedOver, unread: rc.unread, conversations: rc.conversations, searches: rc.searches, learnLink: rc.learnLink, topUpLink: rc.topUpLink } : null;
  // Dark machines (Guy 2026-09-13): a coached client's extension updater that has gone quiet for
  // three days rides on the queue, because the queue is what the coach reads each morning and the
  // updater itself never tells anyone. Best-effort - [] on any failure, never blocks the queue.
  // A Linked Helper machine signed out of LinkedIn for over an hour rides the same list (8 Oct
  // 2026, services/lhSignoutWatch.js) - Rick Wong's campaign sat stopped two days unnoticed.
  // And a campaign that has sent no invitation for four days (services/lhCampaignWatch.js).
  const [darkAlerts, signedOutAlerts, quietAlerts] = await Promise.all([
    require('./extensionDistStore').darkMachinesForCoach(tenant),
    require('./lhSignoutWatch').signedOutMachinesForCoach(tenant),
    require('./lhCampaignWatch').quietCampaignsForCoach(tenant),
  ]);
  const fleetAlerts = [...signedOutAlerts, ...quietAlerts, ...darkAlerts];
  lap('alerts');
  // One line per build: where the time went. Milliseconds; live = the three checks side by side.
  const lt = live.timing || {};
  console.log(`[queue-timing] ${tenant} total=${Date.now() - startedMs}ms stores=${steps.stores} dismissed=${steps.dismissed} live=${steps.live} (crm=${lt.crm ?? '-'} calendar=${lt.calendar ?? '-'} mail=${lt.mail ?? '-'}/${lt.mailSource || '-'}) story=${steps.story} reconnect=${steps.reconnect} alerts=${steps.alerts} people=${preGateCount}`);
  return { items: rc.live, preGateCount, dismissedCount, suppressed: live.suppressed, briefPreparedAt, backlogCreatedAt, fleetAlerts, reconnect };
}

// Story-derived row signals, read from the stored dossiers (one query, tail only) and attached
// HERE so chat and the screen always agree. Decoration only: a store failure leaves the queue
// untouched. Two signals ride the same rows:
//   - "Offered times have passed" (Guy 2026-09-11): the coach's last message offered dated slots,
//     nobody replied, every slot is behind us - the ball is back with the coach whatever the
//     verdict says. Drops and parks are skipped - a resolved "not now" or a dated reconnect makes
//     the offer moot.
//   - Whose message is the last word + how long quiet (Guy 2026-09-26, the Owen Senior card): a
//     'draft' verdict covers both "they wrote, answer them" and "you wrote, nudge them", and the
//     screen dressed every one as REPLY OWED with an empty quiet column. Attached at read time so
//     entries already in the stores are covered without a rebuild. Never overwrites a quietDays
//     the backlog audit already computed.
async function attachStorySignals(items, tenant, todayIso) {
  if (!items.length) return;
  let rows;
  try { rows = await require('./wingguyDossier').listOfferSignals(tenant); } catch (_) { return; }
  if (!rows || !rows.length) return;
  const { offeredTimesSignal, lastWordSignal } = require('./wingguyOfferedTimes');
  const byEmail = new Map();
  const byName = new Map();
  for (const r of rows) {
    if (r.email) byEmail.set(r.email, r);
    if (r.name) byName.set(String(r.name).trim().toLowerCase(), r);
  }
  for (const it of items) {
    const row = (it.email && byEmail.get(String(it.email).toLowerCase())) || byName.get(String(it.name || '').trim().toLowerCase());
    if (!row) continue;
    const word = lastWordSignal(row, todayIso);
    if (word) {
      it.lastDir = word.lastDir;
      if (it.quietDays == null) it.quietDays = word.quietDays;
    }
    if (it.kind === 'drop' || it.kind === 'park') continue;
    const sig = offeredTimesSignal(row, todayIso);
    if (sig && sig.passed) {
      it.offeredTimesPassed = true;
      it.offeredTimes = sig.times;
      it.offeredOn = sig.offeredOn;
    }
  }
}

async function runQueue({ page } = {}, tenant = TENANT) {
  // THE DOOR RULE (Guy 2026-08-15, the day the Follow-Ups screen shipped): the SCREEN is the
  // volume door — chat is the thinking door. A client WITH the screen gets pointed at it first
  // (list still served in full — the phone case matters); a client WITHOUT the feature gets told
  // what it is and how to get it, instead of a confusing empty answer. Coach lookup failure falls
  // through to serving the list as before — a transient Airtable blip must never hide the queue.
  let doorCoach = null;
  try { doorCoach = await require('./clientService').getClientById(tenant); } catch (_) { /* fall through */ }
  const hasScreen = !!doorCoach && String(doorCoach.followupBrief || '').trim() === 'Yes';
  if (doorCoach && !hasScreen) {
    return { text: 'Follow-ups is not switched on for this client (it runs on their own Claude key plus a per-client switch). RELAY, warmly and in your own words: follow-ups isn\'t part of their setup yet — message Guy if they\'d like it — and their manually scheduled follow-up dates are on the Follow-Up Manager tab in their portal.' };
  }
  const screenDoor = hasScreen
    ? 'DOOR RULE — BEFORE relaying the list: tell the human their portal\'s Follow-Ups tab has this same queue with each person\'s story and one-click Draft/Done/Park/Drop, and ask whether they want the list here anyway or a specific person worked on. If they already asked for the list here (or say "show me anyway"), relay it in full as below — chat is always allowed to serve it (they may be on their phone).\n'
    : '';
  const q = await buildQueue(tenant);
  // A coached client's machine gone dark leads the answer whatever the queue holds - it is the
  // one thing here the coach cannot find out any other way (see extensionDistStore.darkMachineAlerts).
  const fleetNote = (q.fleetAlerts || []).length
    ? `⚠ MACHINE CHECK — relay this first, one plain line per person, before the queue: ${q.fleetAlerts.map((a) => a.line).join(' ')}\n`
    : '';
  // The Reconnect list rides a tail note, so every return below carries it. (An "introductions to
  // check on" section sat here too until 31 Oct 2026 - Guy tracks that an intro was made, not how it went.)
  const introNote = require('./reconnectQueue').reconnectNote(q.reconnect);
  if (!q.preGateCount) return { text: `${screenDoor}${fleetNote}The queue is empty — nothing actionable right now (parked people surface on their dates).${introNote}` };
  const deduped = q.items;
  const supp = q.suppressed;
  const suppTotal = supp.booked + supp.ceased + supp.parked + supp.messaged;
  const doneNote = q.dismissedCount ? `, ${q.dismissedCount} marked done on the Follow-Ups screen` : '';
  if (!deduped.length) {
    return { text: `${screenDoor}${fleetNote}The queue is empty — nothing actionable right now (parked people surface on their dates${suppTotal ? `; the live re-check dropped ${suppTotal}: ${supp.messaged} already messaged since the list was built, ${supp.booked} already booked, ${supp.ceased} ceased, ${supp.parked} parked on a reconnect stamp` : ''}${doneNote}).${introNote}` };
  }
  // Chat line per item kind — recommendation-first (Guy 2026-08-29): the triage's advice headline
  // leads when it exists; why_line is the fallback for pre-change payloads.
  // The offered-times flag rides the line too (same fact the screen shows as a tag).
  const passedNote = (it) => (it.offeredTimesPassed ? ` ⚠ the times you offered (${(it.offeredTimes || []).join(', ')}) have all PASSED with no reply - offer fresh ones.` : '');
  const lineFor = (it) => {
    const rec = ((it.recommendation && String(it.recommendation).trim()) || it.whyLine) + passedNote(it);
    if (it.kind === 'drop') return `${rec} → recommended DROP (act only on the human's confirmation; nothing sent, a new message from them still surfaces)`;
    if (it.kind === 'park') {
      return it.parkPassed
        ? `their own window (${it.parkDate}) has PASSED — reach out now, natural opening [draft in dossier]`
        : `${rec} → recommend park ${it.parkDate || '?'} (confirm before stamping)`;
    }
    // A yes with no invite behind it (2026-09-14): the advice IS the action — book it
    // (wingguy_check_time then wingguy_book_meeting on the human's go), no judgment call to make.
    if (it.kind === 'attention' && it.unbooked) return `${rec} → book it on their go`;
    if (it.kind === 'attention') return `${rec} [needs your judgment]`;
    if (it.kind === 'reopen') return `${it.whyLine} (${it.quietDays}d quiet)${passedNote(it)}${draftMarker(it.draftState, 'backlog')}`;
    // The last word is the coach's (2026-09-26, the Owen Senior card): this is a nudge, not a
    // reply owed - say so, with the silence measured, exactly as the screen's chip does.
    if (it.lastDir === 'you' && it.quietDays != null) return `${rec} (your message is the last word - quiet ${it.quietDays}d)${draftMarker(it.draftState, 'today')}`;
    return `${rec}${draftMarker(it.draftState, 'today')}`;
  };
  const PAGE = 10;
  const pg = Math.max(1, parseInt(page, 10) || 1);
  const totalPages = Math.ceil(deduped.length / PAGE);
  const slice = deduped.slice((pg - 1) * PAGE, pg * PAGE);
  const nm = (it) => (it.linkedin ? `[${it.name}](${it.linkedin})` : it.name);
  // The jog rides IN the list (Guy 2026-07-28: "I can't remember what Andrew Bain was about" —
  // making him ask per-person was the slow part). It's already written by the overnight triage;
  // serving it here means the human reads ten lines and already remembers everyone.
  const jogLine = (it) => (it.jog && it.jog.trim() ? `\n    who: ${it.jog.trim()}` : '');
  // The overnight homework for a /wg person is the ANGLE — ride it in the list like the jog.
  const angleLine = (it) => (it.draftState === 'wg-angle' && it.wgAngle.trim() ? `\n    /wg angle: ${it.wgAngle.trim()}` : '');
  // [draft] beside the name = the read-only draft page (jog + message + copy button), signed per
  // person. Reading and copying live there; tweaking/sending/parking stay in chat.
  const { draftUrl } = require('./wingguyDraftLink');
  const draftLink = (it) => (it.draftState === 'ready' ? ` · [draft](${draftUrl(tenant, it.name)})` : (it.draftState === 'wg-angle' ? ` · [card](${draftUrl(tenant, it.name)})` : ''));
  const lines = [
    `${screenDoor}${fleetNote}THE QUEUE — ${deduped.length} actionable, priority order (page ${pg}/${totalPages}; today's brief first, then backlog reopens, then parks). Each person's "who:" memory-jog is part of the list — ALWAYS relay it with their line, and keep their [draft]/[card] link ([draft] opens the ready-made message with a copy button; [card] is a LinkedIn person's context card — their reply gets written live in the thread with /wg, using the "/wg angle" line). Ask for anyone by name for the full detail in chat; "next ten" = next page.`,
    ...slice.map((it, i) => `${(pg - 1) * PAGE + i + 1}. ${nm(it)}${draftLink(it)} — ${lineFor(it)}${angleLine(it)}${jogLine(it)}`),
  ];
  if (pg < totalPages) lines.push(`(${deduped.length - pg * PAGE} more — say "next ten".)`);
  if (pg === 1 && introNote) lines.push(introNote);
  if (suppTotal || q.dismissedCount) lines.push(`\n[live re-check — do not relay unless asked: dropped ${suppTotal} stale entr${suppTotal === 1 ? 'y' : 'ies'} (${supp.messaged} already messaged since the list was built, ${supp.booked} already booked, ${supp.ceased} ceased, ${supp.parked} parked on a reconnect stamp)${doneNote}.]`);
  lines.push('', LEVERS_NOTE);
  return { text: lines.join('\n') };
}

/**
 * The introductions block for one person's dossier (Guy, 10 Dec 2026): who introduced them, who they
 * have introduced to the human, who the human has introduced them to - the whole record, read from
 * the store at serve time (no mailbox read here: prep must stay instant). [] on nothing or any failure.
 */
async function introductionsFor(tenant, { name, emails } = {}) {
  try {
    const log = require('./introductionsLog');
    const rows = await log.listRows(tenant);
    return log.personBlock(log.forPerson(rows, { name, emails: (emails || []).filter(Boolean) }), String(name || '').trim().split(/\s+/)[0]);
  } catch (e) {
    console.warn(`[dossier] introductions block failed for "${name}" (dossier served without it): ${e.message}`);
    return [];
  }
}

/** Serve a person's pre-built dossier — instant, from the store; live CRM fallback on a miss. */
async function runDossier({ name, email } = {}, tenant = TENANT) {
  const dossier = require('./wingguyDossier');
  try {
    const row = await dossier.findDossierByName(tenant, name);
    if (!row) {
      // LIVE FALLBACK (the Steve Martin blind spot, 2026-08-03): the prepared store is fed from
      // the follow-up pipeline + the calendar pass, but a person can still fall between builds —
      // and "no dossier" must NEVER be said about someone the CRM knows intimately. Build a
      // labelled mini-dossier from the Leads record right now; only a CRM miss too is a real miss.
      try {
        const live = await dossier.buildLiveMiniDossier(tenant, { name, email });
        if (live && live.multiple) {
          const cand = live.multiple.map((c) => `- ${c.linkedin ? `[${c.name}](${c.linkedin})` : c.name}${c.headline ? ` — ${c.headline}` : ''}${c.company ? `, ${c.company}` : ''}${c.location ? ` (${c.location})` : ''}`).join('\n');
          return { text: `No prepared dossier for "${name}", and ${live.multiple.length} CRM records match that name — ask the human which one they mean rather than guessing:\n${cand}\nThen call wingguy_dossier again with the full name (or their email).` };
        }
        if (live) {
          const lp = live.payload || {};
          const introductions = await introductionsFor(tenant, { name: lp.name || name, emails: [lp.email, email, ...(lp.altEmails || [])] });
          return { text: dossier.formatLiveDossier(live, { introductions }) };
        }
      } catch (e) { console.warn(`[dossier] live fallback failed for "${name}": ${e.message}`); }
      // Last check before "unknown": is this person WAITING to be added - met on a recorded call,
      // transcript saved, but not in the CRM yet? (2026-09-04) Say so and name the door.
      let waiting = '';
      try {
        const clientService = require('./clientService');
        const coach = await clientService.getClientById(tenant);
        const look = require('./pendingPeopleLookup');
        if (email) waiting = await look.waitingHintForEmail(coach, email);
        if (!waiting) waiting = await look.waitingHintForLead(coach, { name, email });
      } catch (_) { /* the hint is a bonus */ }
      if (waiting) return { text: `No prepared dossier for "${name}" and no CRM record matches that name${email ? ` or ${email}` : ''}.${waiting}` };
      return { text: `No prepared dossier for "${name}" AND no CRM record matches that name${email ? ` or ${email}` : ''} — this person appears genuinely unknown to the system. Double-check the spelling with the human; the live dig (wingguy_lead_correspondence by email, recall transcripts by name) only helps if some history exists under a different spelling.` };
    }
    // Profile-link fallback for dossiers built before `linkedin` was stored in the payload
    // (Guy 2026-07-24: "click through to their LinkedIn profile" while actioning). Best-effort —
    // one light Airtable lookup; any failure just serves the dossier without the link.
    const opts = {};
    try {
      const p = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
      // Always read now (9 Dec 2026): the human's own notes are served LIVE from the record, so a
      // note added since the dossier was built is never missing from it.
      if (p) {
        const clientService = require('./clientService');
        const coach = await clientService.getClientById(tenant);
        if (coach && coach.airtableBaseId) {
          const base = clientService.getClientBase(coach.airtableBaseId);
          const esc = (s) => String(s).replace(/"/g, '\\"');
          const formula = p.email
            ? `LOWER({Email}) = "${esc(String(p.email).toLowerCase())}"`
            : `FIND(LOWER("${esc(p.name)}"), LOWER({First Name} & " " & {Last Name})) > 0`;
          const m = await base('Leads').select({ filterByFormula: formula, fields: ['LinkedIn Profile URL', 'Location', 'Notes'], maxRecords: 1 }).all();
          if (m.length) {
            opts.ownNotes = dossier.gatherOwnNotes(m[0].fields['Notes']);
            opts.linkedin = String(m[0].fields['LinkedIn Profile URL'] || '').trim() || null;
            opts.location = String(m[0].fields['Location'] || '').trim() || null;
          }
        }
      }
    } catch (_) { /* link is a nicety, never block the serve */ }
    {
      const p = typeof row.payload === 'string' ? JSON.parse(row.payload) : (row.payload || {});
      opts.introductions = await introductionsFor(tenant, { name: p.name || name, emails: [p.email, email, ...(((p.emailRecord || {}).addresses) || [])] });
    }
    return { text: dossier.formatDossier(row, opts) };
  } catch (e) { return { text: `Dossier store unavailable: ${e.message}`, isError: true }; }
}

/** The backlog worklist tool: summary / per-person entry / mark done-skip. All instant (stored). */
async function runBacklogTool({ name, action } = {}, tenant = TENANT) {
  const backlog = require('./wingguyBacklogAudit');
  try {
    if (action && name) {
      const it = await backlog.markItem(tenant, name, action);
      if (!it) return { text: `No backlog entry matching "${name}".`, isError: true };
      const row = await backlog.getWorklist(tenant);
      const p = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
      const left = (p.items || []).filter((i) => i.status === 'pending').length;
      return { text: `${it.name} marked ${action}. ${left} pending remain.` };
    }
    const row = await backlog.getWorklist(tenant);
    if (!row) return { text: 'No backlog worklist exists yet — the audit has not been run for this coach.' };
    return { text: backlog.formatWorklist(row, { name }) };
  } catch (e) {
    return { text: `Backlog store unavailable: ${e.message}`, isError: true };
  }
}

// ---------------------------------------------------------------------------
// Learn-from-my-edit (email half) — settle awaiting drafts against sent mail
// ---------------------------------------------------------------------------

/**
 * Cut a sent email's text at the quoted-history boundary, so a reply compares as JUST the human's
 * words, not the thread Gmail/Outlook appended underneath. Conservative: only cuts at the classic
 * markers; an unrecognised quote style just means a noisier diff for the human to dismiss.
 */
function stripQuotedTail(text) {
  const t = String(text || '');
  const markers = [
    /^On .{0,200}wrote:\s*$/m,          // Gmail: "On Fri, 18 Jul 2026 ... wrote:"
    /^-{3,}\s*Original Message\s*-{3,}/mi,
    /^_{5,}\s*$/m,                       // Outlook divider
    /^From:\s.+\r?\nSent:\s/m,           // Outlook header block
    /^>{1}\s?\S/m,                       // a ">"-quoted line
  ];
  let cut = t.length;
  for (const re of markers) {
    const m = t.match(re);
    if (m && m.index < cut) cut = m.index;
  }
  return t.slice(0, cut).trim();
}

const DRAFT_SETTLE_EXPIRY_DAYS = 14; // a draft with no send after this long was abandoned, not edited

/**
 * Settle the tenant's awaiting draft-ledger rows: for each, look for the sent counterpart in the
 * mailbox (thread when known, else subject+recipient), diff generated vs sent (quoted tail
 * stripped), and file an edit pair (surface='email') when the human changed it. Called lazily by
 * wingguy_edit_review — pull-only, no cron. Every failure is per-row and non-fatal.
 * Returns { checked, paired, noDiff, expired, awaiting }.
 */
async function settleEmailEditPairs(tenant = TENANT) {
  const out = { checked: 0, paired: 0, noDiff: 0, expired: 0, awaiting: 0 };
  const store = ledgerStore();
  if (!store) return out;
  let rows;
  try { rows = await store.getAwaitingDrafts({ tenantId: tenant }); }
  catch (e) { console.warn(`[wingguyMailMcp] settle: ledger read failed: ${e.message}`); return out; }
  if (!rows.length) return out;

  const clientService = require('./clientService');
  let coach = null;
  try { coach = await clientService.getClientById(tenant); } catch (_) { /* fall through */ }
  if (!coach || !require('./mailProvider').hasMailbox(coach)) { out.awaiting = rows.length; return out; }

  for (const row of rows) {
    out.checked++;
    try {
      const createdMs = new Date(row.created_at).getTime();
      // Sent counterpart: messages in the draft's thread (or matching subject+recipient when the
      // draft had no thread yet), landed after draft time. The one addressed TO the lead and not
      // FROM them is the coach's send.
      const query = row.thread_id
        ? { threadId: row.thread_id, receivedAfter: Math.floor(createdMs / 1000) - 60, limit: 10 }
        : { anyEmail: row.to_email, subject: row.subject || undefined, receivedAfter: Math.floor(createdMs / 1000) - 60, limit: 10 };
      const found = await mailProvider.findMessages(coach, query);
      if (!found.ok) { out.awaiting++; continue; }
      const candidates = (found.messages || [])
        .filter((m) => String(m.to || '').toLowerCase().includes(row.to_email))
        .filter((m) => String(m.fromEmail || '').toLowerCase() !== row.to_email)
        .filter((m) => !m.date || new Date(m.date).getTime() >= createdMs - 60000)
        .sort((a, b) => new Date(a.date || 0) - new Date(b.date || 0));
      if (!candidates.length) {
        // Not sent yet — or abandoned. After the expiry window, stop looking.
        if (Date.now() - createdMs > DRAFT_SETTLE_EXPIRY_DAYS * 24 * 3600 * 1000) {
          await store.settleDraftRecord({ tenantId: tenant, id: row.id, status: 'expired' });
          out.expired++;
        } else {
          out.awaiting++;
        }
        continue;
      }
      const full = await mailProvider.getMessage(coach, candidates[0].id);
      if (!full.ok) { out.awaiting++; continue; }
      const sentText = stripQuotedTail(htmlToText(full.message.body) || String(full.message.snippet || ''));
      if (!sentText) { out.awaiting++; continue; }
      const pair = await store.recordEditPair({
        tenantId: tenant,
        leadName: row.to_email,
        leadUrl: null,
        surface: 'email',
        generated: row.generated,
        sent: sentText,
      });
      await store.settleDraftRecord({ tenantId: tenant, id: row.id, status: pair.stored ? 'paired' : 'no-diff' });
      if (pair.stored) out.paired++; else out.noDiff++;
    } catch (e) {
      console.warn(`[wingguyMailMcp] settle: row #${row.id} failed (non-fatal): ${e.message}`);
      out.awaiting++;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Transport adapters (same shape as wingguyBookingMcp)
// ---------------------------------------------------------------------------

/** SDK server (the /mcp2 path): register all mail tools on an McpServer instance.
 *  `tenant` scopes the draft to the caller's client (per-request; defaults to Guy). */
function registerWingguyMailTools(server, tenant = TENANT) {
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

module.exports = { prepareOutbound, bannedWordInEmail, finishOutbound, registerWingguyMailTools, legacyToolList, legacyToolCall, TOOL_DEFS, detectAssets, findRetiredUrls, findLeftoverPlaceholders, htmlToText, stripQuotedTail, settleEmailEditPairs, parseLinkedInLast, linkedInEverInbound, classifyLead, computeMailSignals, computeFollowupSweep, runFollowupSweep, chooseFollowUpStamp, coachOwnEmails, stampFollowUpForDraft, buildQueue, deriveDraftState, draftMarker, queueMailFor, queueMailCache };
