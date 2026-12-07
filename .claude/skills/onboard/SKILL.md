---
name: onboard
description: Run a client onboarding move - "onboard <client>" (or /onboard <client>). Works out where that client is in the journey, sets every record field it can, and preps or wraps sessions with email drafts in Guy's voice. Use whenever Guy says he's onboarding someone, has an onboarding session coming up, or has just finished one - AND whenever he asks where a client is up to, what is left or owed, or what is missing in their setup ("where are we up to with Roland?").
---

# Onboard a client - the one door

One command, any time: **"onboard <client>"**. Work out from context which move applies and run it.
Ask only if genuinely ambiguous.

- **STATUS** - "where are we up to with <client>?", "what's left for <client>?". ALWAYS run the
  preflight (`node scripts/wingguy-onboarding-preflight.js <Client-ID>`) and answer from its OWED
  lines, every one of them - never from memory notes or a connector alone. Notes go stale the
  moment a session happens; the preflight reads the live record. (7 Oct 2026: a status answered
  from notes missed Roland's missing recorder, which the preflight lists as step 7 OWED.)
  Run it ON THE SERVER as a Render one-off job (memory: reference_render_jobs_exec) - Guy's laptop
  has no database, so a local run marks steps 3, 6 and 9 "CAN'T CHECK". Never report a CAN'T CHECK
  step as missing.
- **PRE** - a session is coming up (usually tomorrow or today). Output: record fixed, agenda, pre-session email draft.
- **LIVE** - Guy is on the call now, narrating ("we're at step 3", "he just clicked the link"). Act immediately, answer tersely, fix records live.
- **WRAP** - the session just happened. Output: state updated, follow-up email draft, owed-items list.
- **RUN SHEET** - "onboard <client>, concierge" / "make the run sheet for <client>". Output: ONE
  tick-off page for that client, published as an Artifact, every link already in it. See below.

## The run sheet (2026-09-16) - one page, every step, links filled in, ticks

Guy's words: *"almost like an email that I would get, but with everything in it that I can just
tick off"* - and NOT a feature on every client's portal card. Two modes, one generator:

- **Concierge** (default) - the not-technical client Guy sets up HIMSELF over Splashtop in one
  ~40-minute sitting (Alex Solti was the first). Steps = `docs/concierge-run-sheet.md`.
- **Standard** (`--standard`) - the week-by-week journey. Steps = the checklist's THE OVERVIEW.

**Before making it, do everything that can be done from the chair (Guy, 2026-09-16: "preceded
with all the values we possibly can"):**

1. **Read the client's reply to the pre-session email** (Gmail search to/from them, the latest
   thread). Take off it: which email address Wingguy works from, any call recorder, own machine or
   company-managed, Windows or Mac, the day they picked, anything else they volunteered.
2. **Set the record from those answers, no asking** (the record doctrine below): Client Email
   Address if it differs, Timezone, Managed Claude Key when that's the plan. Show the before→after.
3. **Pick the approval link's door from the address** - the MX lookup says Google, Microsoft or
   neither (Zoho / plain hosting = a different lane; say so, don't mint blindly).
4. **Put the answers on the sheet** with `--fact` (one per answer; a key with no value shows as
   "not answered - ask on the call" so nothing silently drops).

How to make it (from Guy's machine - the dev checkout has the `.env`; it needs no server env):

```
node scripts/run-sheet.js <Client-ID> --mint --out <scratchpad>/run-sheet-<Client-ID>.html \
  --fact "Wingguy works from=alex@futurefunding.com.au (Microsoft)" --fact "Recorder=none" \
  --fact "Machine=Windows, his own" --fact "Session=Tue 23 Sep 10am"
```

`--mint` asks Unipile for the calendar-and-mail approval link with our callback in it, so the
record sets itself when the client approves (services/unipileHostedAuth.js). **The link lasts a
day - make the sheet the same day as the session.** Skip `--mint` if the record already shows
Unipile connected (the script skips it anyway). Auth = Guy's own portal token in `.env` as
`WINGGUY_PORTAL_TOKEN` (the same one My Clients uses).

Then publish the file with the Artifact tool, `capabilities: {artifact: {}, sample: {}}`,
favicon 📋. `artifact` = the ticks save into the page itself, so they are there on any device.
`sample` = every step gets an "Ask Claude" box that explains that step from the doc text embedded
in the page (Guy's "I'm up to here and I don't get this", without leaving the sheet).

**"I'm onboarding <client>, I'm up to step N, I don't get this / I need to do X"** in any chat:
read `docs/concierge-run-sheet.md` (or the checklist for a standard client) from origin/main,
run the preflight if the record matters, and answer from the step text - one action, plain
English, no architecture. If he needs a fresh approval link, mint it (the same POST the script
uses, or re-run the script with `--mint`) and hand it over.

Not on the portal: the earlier per-client "Concierge sheet" page and its card button were removed
the same day at Guy's request. The master-record tick box `Concierge Onboarding` it used is now
unused and can be deleted by hand.

## How to answer Guy - the two standing rules

These govern the SHAPE of every reply, not just what gets done. They are also written into
`docs/wingguy-onboarding-checklist.md` on `origin/main`, which is the master copy.

**1. One action for Guy, the rest is Claude's.** He is on a call, in front of a client, with the
clock running. His half of any step is a single thing he can do without leaving the conversation -
usually "paste this into the meeting chat". Minting links, reading account ids out of dashboards,
setting Airtable fields, running health checks: do them, don't narrate them as instructions for
him. If the answer needs him to open a second window, it is the wrong answer - take that half back.

**2. Lead with the action and the offer, never the architecture. Every time, from scratch.**
"What's our next step with <client>?" gets *"I think the first step is for me to mint a Unipile
link for him. Want me to do that?"* - one line, one action, one offer. Not how the plumbing works,
not the lanes, not the caveats. All of that is available the moment he asks for it and never
before. If a real risk needs flagging, one sentence after the offer, not instead of it.

And restate every step in full each time, as though it has never been done before: no "as we
discussed", no assumed memory. He runs sessions across a dozen clients every week. Repeating a
step he remembers costs three seconds; assuming he remembers costs a stalled call in front of a
client.

## Always start by gathering state (parallel where possible)

1. **Memory** - read `project_<client>_onboarding.md` in the memory dir (create it on first contact).
2. **Journey preflight** - run `node scripts/wingguy-onboarding-preflight.js <clientId>` as a
   read-only Render one-off job. It prints the whole journey as
   DONE / OWED / MANUAL, derived from the live system - record fields PLUS real probes (calendar
   through the seam, rules/variables store, transcript-pipe gates, held-capture errors, trap
   checks). This IS the ledger: never keep a stored done-list, it drifts (Ashley 2026-08-20: the
   record looked complete while ingest had been off nine days and the calendar was routed wrong).
   Job recipe: memory `reference_render_jobs_exec` - POST job to prod `srv-cvqgq53e5dus73fa45ag`,
   base64 inline `node -e` or a plain script command, poll, read logs with `resource=<jobId>`.
   For anything the preflight doesn't cover, read the row with `getClientById` the same way -
   never trust a cached/remembered record state.
3. **Latest transcript** - `recall_latest_transcript` with the client's email (store first, never raw fathom_*).
4. **Latest emails** - Gmail search to/from the client; read the most recent onboarding thread in full.
5. **The process** - `git fetch origin && git show origin/main:docs/wingguy-onboarding-checklist.md`
   (steps 0-14 with say-to-client wording, checks, traps). `wingguy_onboarding_guide` serves the same doc.
   ⚠ RENUMBERED 2026-09-06 (15 beats; rules moved to step 6 as HOMEWORK; the extension is now
   steps 9-10, the Anthropic key 11, /wg 12, the feature tour 13, LH + the VPS 14). The preflight
   script prints the SAME numbers - they were brought into line the same day, so a preflight line
   and a doc step with the same number are the same thing.

Then place the client on the journey: which checklist step is DONE / IN FLIGHT / NEXT.

## The journey order from 6 Oct 2026 - eight stops, RECONNECT SECOND, Linked Helper last

**This is the running order for every NEW client (Guy, 5-6 Oct 2026).** The checklist's step
numbers are names, not the order - its "THE ORDER OF PLAY" section and
`content/client-journey.json` (what the client sees on Start Here, with their own progress) are the
order:

1. **Connect Wingguy to Claude** - session one: steps 0, 1.
2. **Reconnect** - starts session one: step 15. Show the journey page, then they click the LinkedIn
   link ON the call ("get me the LinkedIn link for <client>" / the Reconnect panel on My Clients).
3. **Your key and your voice** - HOMEWORK before session two: steps 11 and 6. The post-session-one
   email carries BOTH. Session two cannot run without them.
4. **Wingguy inside your LinkedIn messaging** - session two: steps 9, 10, then 16 (in THEIR Claude: "set up my
   reconnect list" - description, 30 samples, two yeses) and 12 (the /wg demo on a real Reconnect row).
5. **Calendar and email** - session three: steps 2, 3, 4, 5.
6. **Your calls, remembered** - session three: steps 7, 8.
7. **Your daily rhythm** - from session two on: step 13.
8. **New connections** - last: step 14.

So session one ends on ONE click (the LinkedIn link), not a calendar hook-up; a "ready for a
session" email reaches Guy when their first batch of history is in (overnight); and session two's
wow is their first real messages to people who already know them. When placing a client, use this
order - a client with step 15 done and step 16 owed is on SESSION TWO whatever else is unfinished.
Existing clients (set up before this) are NOT moved onto it: Reconnect is offered to them one at a
time when Guy chooses, and `Client Journey` = Yes on their record shows them the journey.
Reference: docs/RECONNECT-BUILD-PLAN.md ("The client process" and "The whole client journey").

### Still true within that order - Linked Helper LAST (decided 2026-08-22)

For NEW clients, checklist steps 0-13 (the Wingguy plumbing, through to the extension and the
feature tour) fill the early sessions and the Linked Helper hookup + first campaign are the
CLOSING move (checklist step 14, which is also where the VPS conversation belongs). The early sessions
build trust and delight; LH's fiddly, get-it-right-critical setup lands when the client
understands why. Never open a new client's journey with LH, and never let the final session start
the targeting decision from scratch: the targeting CONVERSATION begins at session 1 and threads
through every session - point the client at the Wingguy Learning topics (who you're looking for /
finding your audience / your LinkedIn profile) and the prep question to ask Wingguy: *"talk me
through who I should be looking for and how to build my search"*. The LH trial clock only starts
at first campaign launch, so nothing burns while LH waits. Clients already mid-journey on the old
LH-first order (Luke, Matthew) finish that way, but still get the prep question.

**Between the campaign-build session and the launch session, every client gets the search and
message starter** - a personal first-cut search plus three connection messages built from their
own calls, sent the morning of the launch session. Pattern: section 7 of
[email-templates.md](email-templates.md). Guy checks it before it goes.

## The session arc - onboarding is a SERIES, not one big call

Clients get ~30-minute weekly sessions, so the checklist's steps spread across several of them.
The goal is long-term, delighted clients who advocate - and the arc is what builds that. Every
session gets the same drumbeat, and the PRE and WRAP emails are the product as much as the call:

1. **Preflight with live proofs** (the journey printout above).
2. **PRE email** the morning of (or day before) - the finish-the-plumbing pattern in
   [email-templates.md](email-templates.md). Pre-call homework is what makes a 30-minute slot
   enough: anything the client can bring ready (a key, a signup, a refresh) goes in the email.
3. **The session** - end it with one live "wow" demo chosen from whatever just got plumbed.
4. **WRAP email** + memory update (see WRAP specifics).

**The live-proof rule (non-negotiable):** never write "X is live - try it" in any client email
until X has been exercised as THAT client, that day. Run the door, read the result, then promise
it. The fastest way to lose an advocate is a "try this" that doesn't work; the fastest way to make
one is five promises in an email that all work first go.

## The record doctrine

- **Objectively-right fields: set immediately, no asking.** Timezone, phone and LinkedIn URL (through
  their one door - below), launch date, client email corrections, Calendar Read IDs=all at the calendar step, Thanks for
  Connecting when the plan includes it - anything whose correct value is already known from
  emails, transcripts, or the checklist. Show Guy the batch as a short before→after diff in the
  same message that reports it done.
- **Decision fields: recommend once, then set on Guy's word without re-asking.** Managed vs BYO
  key, service level, Wingguy Enabled (extension), Followup Brief, calendar scope choices.
  Present as: recommendation + the argument against + one question.
- **Verify every write** in the job output (blank→set), and re-read the field if anything looks off.
- **Meeting link, phone, LinkedIn URL and timezone have ONE door** - never write Meeting Link /
  Phone / LinkedIn URL / Timezone on the record directly. On a call, the client types them on
  their setup page (the save writes the record too). Otherwise run
  `node scripts/client-facts.js <Client-ID> meeting_link=<url> phone="..." linkedin=<url>
  timezone=<city>` as a Render job, dry run first, then `--commit` - it writes the setup page and
  the record together. A direct record edit is how Joshua got two different Meet links (12 Oct).

## Traps - every one of these actually happened

- **The connector URL is per-client**: `https://pb-webhook-server.onrender.com/mcp2/` + THEIR
  Portal Token. Never paste Guy's own URL to a client (Owen + Dean got Guy's, 2026-08-19).
- **Followup Brief = Yes only AFTER their Anthropic API Key is on the row** (BYO clients) -
  otherwise the brief just SKIPS them every night ("your Claude key isn't set up yet - message
  Guy"). It never runs on Guy's key - a keyless BYO client is BLOCKED, not charged to Guy
  (`config/anthropicClient.resolveClientAnthropic`, Guy's rule since 15 Aug 2026; the only
  platform-key lanes are the owner, `Managed Claude Key = Yes`, or WINGGUY_PLATFORM_KEY_CLIENTS).
  Never tell Guy a client is running on his key.
- **Unipile calendar tenants: leave Calendar Email BLANK** - a set Calendar Email forces the
  Google service-account path (`providerForInfo` in services/wingguyCalendar.js).
- **Wrong-account trap on every OAuth connect** - the permission screen belongs to whoever is
  logged in. Check the account shown, every client, every time. Many clients have 2+ Google
  accounts (check the record email vs the correspondence email - they often differ).
- **Unipile hosted-auth link**: one link covers calendar AND email. A link minted by the run
  sheet / `POST /api/client-board/:id/unipile-link` carries our callback, so on approval the row
  sets itself (Unipile Account ID, both providers, Read IDs=all, Calendar Email blanked). A link
  minted BY HAND in the dashboard has no callback - then read the new account_id out of the
  Unipile dashboard and set those fields yourself. Delete stray accounts the client connected by
  mistake (they bill).
- **Sales Navigator gifts only take on never-Premium accounts** - confirm history before promising.
- **Extension delivery: the PULL UPDATER is the default lane (since 2026-09-03); OneDrive serves
  the clients already on it - never improvise delivery on a call** (Ashley 2026-08-20: ten
  minutes of a 30-minute session lost to OneDrive). Updater = remote access (Splashtop) →
  `node scripts/extension-install-command.js <Client-ID>` prints ONE paste-able PowerShell line →
  machine pulls daily + at login and checks in → `node scripts/extension-fleet.js` on prod shows
  it. Doc: docs/extension-updater.md. The preflight's step 9 reads the check-in ledger first
  (recent = DONE, 3+ days = STALE, none = falls back to the folder fields), so a blank
  Extension Folder Provider/Ref on an updater client is NOT a gap - Sam Noble and Rick Wong are
  on the updater with blank folder fields. OneDrive lane doctrine, ask email, and frozen
  instruction cards live in the checklist's "THE EXTENSION UPDATE FOLDER" section (origin/main
  docs/wingguy-onboarding-checklist.md): ask cloud + Windows/Mac → send the ONE matching card →
  client replies "done" → Guy confirms the share arrived BEFORE the session → set Extension
  Folder Provider/Ref on the row → `scripts/ship-extension.js --client=<id>` pushes and
  verifies. Cards are frozen canonical text - send them verbatim, never re-derive; a client
  stalling on a step means fix the card the same day. Fallback zip if ever needed:
  `git archive "origin/main:wingguy-extension" --prefix=Wingguy/ --format=zip` - unzip target
  somewhere permanent, never Downloads.
- **Client keys never travel by Zoom chat** - Ashley's key was pasted there one session and lost.
  The pattern that works: client pastes it in the meeting chat, Guy relays it HERE immediately,
  Claude stores it on the row and confirms masked, on the call.
- **A key with no credit behind it is a dead key** - Ashley's /wg came up and failed with "no
  money on my account". When a client already has console keys, still confirm their account has
  CREDIT (prepaid API billing) before promising drafting works.
- **Granola API key needs their Business plan; Fathom's API is on the FREE plan** (verified twice).
- **Stale-snapshot**: after new tools ship, clients need Settings → Connectors → Refresh Tool
  List + fresh chat.
- **`wingguy_create_draft` stamps a Follow-Up Date on To-recipients that match a lead** - after
  drafting to a client who is also a lead, flag the spurious stamp so Guy can clear it.

## Emails

- **"Draft" means show in chat first.** Compose the email, show Guy the full text here, iterate
  until he's happy, and only THEN push via **`wingguy_create_draft`** (never the Gmail
  connector, never patch an existing draft - new draft + delete). The tool never sends; Guy
  sends from Gmail.
- Shell: the `email-html-format` instruction (fetch via `wingguy_rule_get` if not in context) -
  Arial 14px named in full, line-height 1.4, #333333, inline styles, 8px paragraph margins,
  related sentences share a <p> with <br>, links Gmail blue #1155CC, close "Cheers," +
  "(I know a) Guy" via <br>.
- Patterns and worked examples: [email-templates.md](email-templates.md) in this folder.
- House style: plain ` - ` dash never an em dash, Australian English, "instructions" never
  "rules" in client-facing wording, first person Guy, never praise Wingguy's own drafting.
- BCC `notes@mg.knowaguy.com.au` on client emails (Guy's standing pattern; the old track@mail.australiansidehustles.com.au still works, retired 7 Dec 2026).
- Show Guy the finished draft content in chat when reporting it done.

## WRAP specifics

- Update `project_<client>_onboarding.md` with: what got done (with proof), what's owed by whom,
  next session date/agenda, and any new traps hit. Update the MEMORY.md hook line.
- Draft the follow-up email: what we got done - homework (max 2-3 concrete items, written
  because verbal homework does not stick) - what's next.
- **Did the screens match the pictures? (Guy 2026-12-01)** For every stop the client walked from a
  page with pictures - the Claude key, the extension, Fathom, renting the machine
  (knowaguy.com.au/your-machine), opening it, the licence - check the transcript for any moment a
  screen did not match what the page or their Claude described, and ask in the wrap email: "Did
  every screen look like the pictures? If one didn't, email me a screenshot." A mismatch goes in the
  owed list as "page out of date: <page>, <what differed>" and Guy is told in the report. These
  screens sit behind a login, so a client walking them is the only check they get; the public ones
  (OVH's order page, stock, prices) are watched by `services/supplierWatch.js` and
  `scripts/check-supplier-screens.js`, which email Guy by themselves.
- **Referrals (2026-09-14):** if the client introduced someone to Guy on the call, or Guy promised
  them (or their referral) an introduction, log it with `wingguy_referrals` (action=log; direction
  "To Guy" for their intro, "From Guy" + introduced_to for Guy's promise). A referred prospect who
  had a call or demo moves along with action=update. This is the only record - Gmail is not.
- **At the LH-launch wrap (step 14, the final session): set "Email Series Start Date" on the
  Clients row** - convention = that session's date (Guy 2026-08-23). The client email drip starts
  there and takes over the drumbeat when sessions stop. The preflight's Linked Helper line polices it.
- **At the VPS build wrap (the session where the client's Linked Helper machine went live), set
  the two human fields the machine cannot report itself (Guy 2026-09-10):** `Remote Access
  Method` = "Tailscale RDP" and `Remote Access Consent Date` = that session's date (the client
  agreed on the call to Guy having standing access to a machine that is theirs). Everything else
  about the machine - `LH Account ID`, `Machine Address`, `Machine Tailscale`, `Machine Status`,
  `Machine Last Seen` - is written by the machine's own watchdog report every five minutes
  (routes/linkedHelperMachineRoutes.js) once `Machine Report Secret` is set on the row and
  REPORT_URL/REPORT_SECRET are in the machine's /etc/linked-helper-machine.conf. If those fields
  are blank a day after the build, the reporting is not wired, not the machine dead. Never type
  them by hand.
  (`Remote Access Method` is GUY's road into the machine - it stays "Tailscale RDP" even though the
  client now gets in by web link.)
- **The client gets into their machine by a WEB LINK (Guy 2026-09-29) - this replaces the desktop
  icon and the client-side Tailscale of 26 Sep.** `https://<client-id>.mywingguy.com` -> their
  email -> a six-digit code -> the machine's screen in a browser tab. Built with
  `node scripts/machine-browser-link.js <Client-ID> --install`, which writes `Machine Link` on
  their row. When prepping anything to do with a machine: (1) check the row has a `Machine Link`
  and `Machine Status` ends `web link ok`; (2) check the address the client will TYPE is allowed -
  it is their `Client Email Address` plus `Machine Link Emails`, and Guy's emails do not always go
  to the address on the row (`--add=` fixes it); (3) point them at knowaguy.com.au/open-your-machine
  and knowaguy.com.au/your-campaign. `Machine Icon Proven` is still the proof field = the day the
  CLIENT opened it themselves; the preflight's step 14 line flags a built machine with it blank.
  Never write "icon on your desktop", or tell a client to install Tailscale, in an email.
- **A machine build never pauses for Guy (Guy 2026-10-01).** Steve Nelson's build finished in 20
  minutes, then sat for hours waiting on a Tailscale login-link click and an email address. Mint
  the join key yourself - `TS_AUTHKEY=$(node scripts/tailscale-auth-key.js <Client-ID>)` - and
  never use the `tailscale up` login link. Build the web link with the addresses already on the
  row; a missing one is `--add=`ed later. Finish everything, THEN tell Guy what is still owed.
- **The machine call is no longer for signing in - it is for the campaign (Guy 2026-09-30).** The
  client signs in to Linked Helper and LinkedIn alone through their link, and the machine brings
  across any waiting history and builds the ONE connect campaign by itself (`Machine Status` ends
  `setup waiting` / `setup done` / `setup STOPPED - why`). That campaign is a template carrying
  Guy's note and Guy's name, so the sitting with Guy - note, batch size, days, search - happens
  BEFORE it starts. In Guy's words: the machine move is self-serve, the campaign is not. As at
  30 Sep 2026 no client has yet been through the self-serve sign-in; say so rather than promise it.
- **Suggested-prompts calibration (Guy 2026-08-23):** the wrap email's literal prompts-in-quotes
  are picked as TWO that exercise what this session just plumbed + ONE that points at the next
  step so it never lands cold. Use Wingguy Learning topics as the pointing device ("ask Wingguy:
  talk me through..."), and the live-proof rule applies to every prompt: exercised as THAT client
  that day, or it doesn't go in.
- If the transcript hasn't filed yet, say so and pick it up when it has - don't wrap from memory.
- **Owed items go on the board, not only into memory (2026-09-09).** Every promise made on the
  call - by Guy (promo code, an intro, a card to send) or by the client (homework) - becomes a
  row in the master base's `Client Tasks` table: `Client` = the client's record, `Task` = the
  promise in plain words, `Phase` = **"You owe"** (Guy's) or **"They owe"** (the client's),
  `Status` = Todo. The My Clients board reads exactly those two phases and shows them on the
  card; mark a row Done when it is kept. Anything else in Client Tasks is the old LH curriculum
  and is ignored by the board.
- **The board's groups are steered by two record fields.** `Launch Date` set = on the
  onboarding journey. `Coaching Status` = **Paused** parks a client under Paused with their
  access left on (a billing pause, "too busy this quarter"); **Graduated** moves them to
  Running - set it at the LH-launch wrap together with the Email Series Start Date.
