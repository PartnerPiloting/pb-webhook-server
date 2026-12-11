# Wingguy client onboarding - the live-call guide

This guide is built for a three-way session: **you** (Guy) on a call with the **client**, with a
**Claude chat** open beside you. You ask Claude for the overview, read it out, and as you reach
each step you say "expand step 3" and read the detail - to yourself or straight to the client.

How each expanded step is laid out:

- **Say to the client** - words you can read out loud, as-is
- **You do** - your actions. ONE action per step wherever it can be one
- **The client does** - their actions, in plain click-this-then-that language
- **Claude does** - everything else: the minting, the lookups, the field writes, the proving
- **Check it worked** - before moving on (some checks are "ask Claude to run...")
- **Watch out** - the traps. Every one of these actually happened during the Julian pilot
  (July 2026); none are hypothetical.

### THE TWO STANDING RULES (they govern how every step above is delivered)

**1. One action for Guy, the rest is Claude's.** Guy is on a call, in front of a client, with the
clock running. His half of any step should be a single thing he can do without leaving the
conversation - usually "paste this into the meeting chat". Minting links, reading account ids out
of dashboards, setting Airtable fields, running health checks: Claude's half, silently. If a step
reads like it needs Guy to open a second window, it is written wrong - rewrite it.

**2. Lead with the action, not the architecture. Every time, from scratch.** When Guy asks "what's
our next step with <client>?", the answer is the one action and an offer to do it - *"I think the
first step is for me to mint a Unipile link for him. Want me to do that?"* - not an explanation of
how the plumbing works. The explanation is available the moment he asks for it, and never before.
And restate the step in full every time, as though it has never been done: no "as we discussed",
no assumed memory. Guy runs sessions across a dozen clients every week. The cost of repeating a
step he remembers is three seconds; the cost of assuming he remembers is a stalled call in front
of a client.

---

## THE ORDER OF PLAY FROM 6 OCTOBER 2026 - eight stops, Reconnect second

**Decided by Guy, 5-6 Oct 2026.** A new client now STARTS with Reconnect - waking up the people
they already know on LinkedIn - because it gets them into real conversations in days, with people
who already said yes once, before anything fiddly is set up. That pulls three things EARLIER than
the numbered steps below had them (their Claude key, their instructions, the extension) and pushes
calendar, email and the recorder back a session. Linked Helper stays last.

**The step NUMBERS below have not changed** - they are names now, not the running order. The
preflight, the Client Tasks and the onboard skill all refer to steps by number, so the numbers
stay put and THIS table is the order. Two steps are new: 15 and 16.

The one written version of the eight stops - what the client sees on their Start Here page, with
their own progress - is `content/client-journey.json`. Change names or order THERE, and here.

| Stop (what the client sees) | When | Steps, by number |
|---|---|---|
| 1 Connect Wingguy to Claude | Session one | 0 [solo], 1 |
| 2 Reconnect | Starts session one | **15** - show the journey, they click the LinkedIn link ON the call |
| 3 Your key and your voice | Homework before session two | 11, 6 |
| 4 Wingguy inside your LinkedIn messaging | Session two | 9, 10, **16**, 12 (the /wg demo is on a real Reconnect row) |
| 5 Calendar and email | Session three | 2, 3, 4, 5 |
| 6 Your calls, remembered | Session three | 7, 8 |
| 7 Your daily rhythm | From session two on | 13 |
| 8 Your Linked Helper machine | Last, on purpose | 14 |

**What this changes on the day:**
- **Session one ends with one click, not a hook-up.** Connector, the journey page, the LinkedIn
  link. Their history starts arriving that night (3,000 conversations a day, newest first) and you
  get a "ready for a session" email. Do not wait for the whole history - the first batch is plenty.
- **The homework email after session one carries BOTH the Claude key and the instructions.**
  Session two cannot run without them: the reading runs on their key, and the standing rule holds -
  never demo drafting before step 6, or the first message they see will not sound like them.
- **Session two is the wow.** Extension in, their Reconnect list switched on, and their first real
  messages sent to people who know them.
- **The key is a hard gate on the extension (13 Oct 2026).** A BYO client with no Claude key does
  not get the extension: the preflight prints step 9 as BLOCKED, their portal shows the key box
  instead of the download, and /wg asks for the key before it reads anything. Check the key is in
  before session two starts, not on the call.
- **Existing clients** (set up before this) are not on this road. They are offered Reconnect one at
  a time, when Guy chooses; setting `Client Journey` = Yes on their record shows them the journey.

---

## THE OVERVIEW - the whole journey, one paragraph per step

**Reordered 2026-09-06.** The rules session moved from step 2 to step 6 and became homework; the
proving steps (calendar, email, extension) were split out as beats of their own; the extension came
in off its parallel track and into the numbered spine; and the journey now runs all the way through
to the Linked Helper and VPS conversation. The reasoning for the rules move is in STEP 6 EXPANDED.

Each step is tagged with who does the work: **[live]** on a call together, **[homework]** them, in
their own time, **[proof]** a beat that exists only to prove the step before it, and **[solo]** me,
before or between sessions.

**Step 0 - I get your record ready (before our call). [solo]** Behind the scenes there's a row with
your name on it - your status, your timezone, your secret access key. I set that up and run an
automatic health check on it before we start, so everything you touch from here just works.

**Step 1 - Connect Wingguy to Claude (2 minutes). [live]** I send you a private link, you paste it
into your Claude's settings, and from then on Wingguy lives inside your own Claude - you just talk
to it in any chat. This is the doorway; everything else happens through it. Then one more minute: we tell your Claude to ask Wingguy first, before its own
memory - I give you the exact words to paste, and a thirty-second check proves it took.

**Step 2 - Wingguy meets your calendar and your mailbox (5 minutes, one approval). [live]** You
click one link and approve once. Your calendar, so Wingguy can offer meeting times that are
genuinely free - checking ALL your calendars, personal ones included, so it never double-books you.
And your mailbox at the same time: for Google and Microsoft clients the two happen in the same
click. One thing to get right here: approve it from the correct account (we'll check together).

**Step 3 - We test your calendar. [proof]** Its own step on purpose. You ask Wingguy what's on your
calendar this week and check it against reality - including something you know is on your personal
calendar. Until you've said "yes, that's my week", the step before it isn't finished.

**Step 4 - Your meeting link (5 minutes). [live]** Every invite Wingguy books needs a "click here to
join" link. We use one reusable personal link - yours - on every invite, automatically. If you don't
have one yet we'll create it together on this call, and switch on the waiting room so nobody wanders
into the wrong meeting.

**Step 5 - We test your email. [proof]** You ask Wingguy to find a recent email from someone you
know, then to read you the whole thing. Finding it proves the connection; reading it proves the
depth. (Zoho clients connect their mail here first - it's the one lane where mail is a separate job
from the calendar.)

**Step 6 - Your instructions, in your own time (about 20 minutes). [homework]** You open a chat any
time that week and type "let's set up my rules", and Wingguy interviews you - your voice, your
offer, what you'd never say. That's what makes everything it writes sound like you and not like a
robot. It's homework rather than call time, and it comes AFTER you've watched Wingguy read your
diary and your mail, so you already know what you're setting up and why.

**Step 7 - Your meeting recorder. [live]** The first time you say "draft an email based on the
transcript of the call we just had" and see the job it does, you'll get it - that's not just work
off your plate, it's the strain of holding the call in your head, gone. Then before your next call
you'll say "prep me for my meetings" and Wingguy pulls the transcript from last time and clues you
in. After those two moments you will not want a single transcript to ever be missed. We use Fathom:
free, reliable on Zoom, and you connect it yourself in two minutes - paste one key into your
portal and it shows you your latest recording as proof. (See the expanded step before promising it.)

**Step 8 - The dress rehearsal (10 minutes). [live]** We prove the whole chain works: Wingguy offers
times for a real lead, books a test meeting, the invite arrives with your link on it, and we cancel
it together. After this you're live in chat, and everything that follows is the extension.

**Step 9 - Your Wingguy extension, shipped and installed. [solo, then live]** The piece that puts
Wingguy inside LinkedIn. I install a small updater on your computer over a remote session - it
fetches every improvement I make from my server by itself, daily and at login, so nothing ever
reaches you as a download. (Older setups use a shared OneDrive folder for the same job.) Then we load
it into your browser together - it's the fiddliest single step in the journey, so we do it on a
call. It can go in before your Claude key (step 11) - it just won't write anything until the key is
saved, and /wg will tell you so.

**Step 10 - We prove the extension works for you. [proof]** Installed isn't the same as working. You
open your portal once in that browser - that's how the extension knows it's you - then open any
LinkedIn profile and type /wg, and the panel appears. Skip the portal step and a perfectly good
install looks broken.

**Step 11 - Your own Claude key (BYO clients only, ~15 minutes). [homework]** Some things Wingguy
does happen on our servers while you're asleep - overnight it reads your follow-ups and pre-writes
your drafts - and your LinkedIn drafting runs there too. That work runs on a Claude API key that's
yours: you create it, you put a monthly spend cap on it, and you can switch it off any time. I send
this one as an email rather than walking it live: it's fifteen minutes of clicking around a website
that isn't ours, and it's better done at your own pace. The extension can go in before it, but won't write anything until it's in. (On a managed plan? Skip this - your
drafting runs on my account and there's nothing for you to do.)

**Step 12 - We put /wg to work on a real profile. [live]** The payoff. Your key is in, your
instructions are set, the panel loads - so now it drafts in your voice on someone you'd genuinely
reach out to, with you watching. Your edit of that first draft is the lesson: it's a starting point,
not an oracle, and editing it teaches Wingguy at the same time.

**Step 13 - The rest of what it can do. [live]** Now that the core works, the things you'd never
find on your own. The one to lead with: people you've met on a recorded call can be added as leads
without a LinkedIn URL at all, and their transcripts attach to them properly. Then prep-me-for-my
-meetings, the follow-up queue, and your history with any person - pick the two or three that fit
this client rather than touring the whole cabinet. And one for every client: after a few weeks of
sends Wingguy will nag about unreviewed edits - type "review my edits - have a stab at the patterns
and save them" and Claude turns your changes into instructions.

**Step 14 - Linked Helper, last on purpose, and where it should run. [live]** The engine that fills
your database goes in last, once everything above is proven, your targeting has had a few weeks to
settle, and your profile says connector. Nothing is lost by waiting - the trial only starts when the
first campaign launches. The machine it runs on - a small always-on computer in an Australian
data centre, yours, about $20 a month - is bought earlier, in ten minutes with your own Claude
walking you through it, and built by me. You get a link that opens it in your web browser, and you
sign in to Linked Helper and LinkedIn on it in your own time; this is the session where we go
through your campaign together before it starts.
From here the journey stops being plumbing and starts being strategy.

## STEP AUTO - what the join page does by itself (added 2026-09-06)

**Nothing here is yours.** A client paying at knowaguy.com.au/join fires Stripe's
`checkout.session.completed`, and `services/joinProvisioningService.js` runs ten idempotent steps in
about twenty seconds. Live-drilled with a real $250 on 4 Sep 2026; **Kay Ridge is the first real
one**, so treat her run as the proving run and read the notify email properly.

**The ten steps, in order:**

1. `create_row` - births the master Clients row, Status **Paused**
2. `send_ack` - acknowledgement email, as Guy
3. `create_base` - builds their own leads base
4. `validate_base` - checks it against `config/clientBaseSchema.json`
5. `finish_row` - the defaults below
6. `mint_token` - their Portal Token
7. `activate` - Status **Active**. Deliberately BEFORE the draft: their access never waits on
   Guy's inbox
8. `create_tasks` - their 20 tasks from the templates
9. `draft_welcome` - welcome email drafted into Guy's mailbox, **never auto-sent**
10. `notify_guy` - the "it's done" email, carrying any MANUAL / SEED / VALIDATION warnings

**Set automatically, so do NOT set these by hand:**

Client ID (slugged from their name, deduped `-2`..`-9`), Client Name, Client First Name, Client
Email Address, Stripe Customer ID, Stripe Subscription ID, Status Active, Status Management Manual,
Billing Source stripe, Coach Notes (join provenance + referrer), Airtable Base ID, Portal Token,
Service Level `1-Lead Scoring`, Profile Scoring Token Limit 6000, Post Scoring Token Limit 3000,
Posts Daily Target 10, Leads Batch Size for Post Collection 10, Max Post Batches Per Day Guardrail 3,
Post Scrape Batch Size 10, Processing Stream 1, Coach, Coaching Status Active, Timezone
`Australia/Brisbane`, Wingguy Enabled Yes, Thanks for Connecting Yes, Followup Brief Yes.

**What is still yours after it runs:**

- [ ] **Send the welcome draft.** It sits in Guy's mailbox and is never sent automatically - that is
      by design, so nothing goes out unread.
- [ ] **Timezone, if they are not on Brisbane time.** See the watch out below.
- [ ] **Wingguy Enabled** - it arrives `Yes`. Correct for anyone getting the extension; turn it OFF
      for a chat-only client.
- [ ] Everything from step 1 onwards: connector link, calendar and mailbox, meeting link, recorder,
      their Anthropic key, the extension folder.
- [ ] **Managed vs BYO** - `Managed Claude Key` arrives blank, which means BYO. Right by default;
      set it to Yes only for a managed-plan client.

**Watch out - the Timezone is hardcoded.** Provisioning writes `Australia/Brisbane` flat; it is not
derived from anything the client typed. Every meeting time Wingguy ever shows them or their leads
uses this field, so a wrong one makes every offered time wrong and looks like a booking bug rather
than a field. Check it on every new joiner. (Kay is Maleny - same clock - so she happens to be
right. The next one may not be.)

**Watch out - two switches arrive ON that the manual checklist says to leave off.** `Wingguy Enabled`
and `Followup Brief` are both set to `Yes` by provisioning. See step 11 for what the Followup Brief
one actually costs now - the old warning about it was out of date.

**Watch out - check `manualSteps` is empty on the first real run.** Bases used to need three
hand-built fields after every join (Profile Key formula, Date Created, Posts Relevance Status). The
zero-UI schema removed them on 4 Sep 2026 and was proven on staging, **not yet on a real prod join**.
The notify email lists anything the builder could not do as `MANUAL:` lines. Empty means it held.

**Watch out - an existing payer short-circuits.** If the payer already has a Clients row (matched on
Stripe customer id, then email), provisioning stops before creating anything, captures the
subscription id onto the existing row, and emails Guy. Deliberate - it may be a rejoin or a duplicate
payment. **The money is untouched; refunds are Guy's to do in Stripe.** Nothing is prevented before
payment: there is no email pre-check, by design.

**If a step fails** the chain stops clean at that step, emails Guy, and keeps its place; every step
is idempotent so nothing double-runs on resume. Retry with
`POST /api/join-provision/jobs/:id/retry` (x-debug-key). The ledger is Postgres
`join_provision_jobs`, keyed by checkout session id. Last resort: **resend the checkout event from
the Stripe dashboard.**

---

## STEP 0 EXPANDED - check what is left on the record (you, solo, before the call) [solo]

Since auto-provisioning went live this is a **read**, not a build - the join page did the
building (see STEP AUTO above). What follows is the checklist of what to verify, and what to set
by hand for a client who did NOT come through the join page.

**You do:**

- [ ] On their Master Clients row: **Status = Active**. An inactive client can't connect at all.
- [ ] **Portal Token** is set. This is their secret key - it's what makes their personal Wingguy
      link work and keeps everyone else out.
- [ ] Their own **leads base** is linked on the row.
- [ ] **Timezone** is filled in. Every meeting time Wingguy ever shows them or their leads uses
      this. Wrong timezone = every offered time is wrong.
- [ ] **Wingguy Enabled = Yes** only if they're getting the Chrome extension (the LinkedIn
      drafting tool). Chat-only client? Leave it alone - it has nothing to do with the connector.
- [ ] Decide the plan (this is about the AI that powers **server-side drafting** - the overnight
      brief and the Chrome-extension drafting; it is NOT the chat, which always runs on the client's
      own claude.ai subscription):
      - **Bring-your-own (default, like Julian):** leave **Managed Claude Key** blank. They create
        their own Anthropic API key at Step 11 and you paste it into their **Anthropic API Key**
        field. Their drafting then runs on their key + their spend cap - not your account.
      - **Managed plan:** **Managed Claude Key = Yes**. Their drafting runs on your account (they
        pay you); leave **Anthropic API Key** blank and skip Step 11.
- [ ] **Followup Brief = Yes** only once the AI lane above is settled. For a BYO client, do NOT
      switch it on until their **Anthropic API Key** is in the record - otherwise their overnight
      brief quietly runs on YOUR key instead of theirs (see Step 11's "Watch out").

**Check it worked:** ask Claude - *"run the onboarding preflight for [client ID]"*
(`scripts/wingguy-onboarding-preflight.js <clientId>`). It prints the whole journey - every step
DONE / OWED with live probes, not just record fields - so you see exactly where this client is
before every session, not only the first one. All green on today's steps before the call.
(The original record-only check, `scripts/wingguy-julian-preflight.js`, still exists.)

---

## STEP 1 EXPANDED - the connector [live]

**Say to the client:** "Wingguy is going to live inside your own Claude - the same Claude you
already use. I'm sending you a private link right now. It's your personal key, so keep it to
yourself - don't forward it or put it in a shared doc."

**You do:**

- [ ] Build their link: `https://pb-webhook-server.onrender.com/mcp2/` + their Portal Token.
- [ ] Send it by DM or direct email only, together with the ready-made instructions from
      [wingguy-connector-install.md](wingguy-connector-install.md) section 2.
- [ ] If the link ever leaks: regenerate their Portal Token - the old link dies instantly.

**The client does:**

1. Opens **claude.ai** → **Plugins** (left-hand menu) → **Add** - Claude renamed Connectors to Plugins by Dec 2026
2. Clicks **Add custom connector**
3. Names it **Wingguy**, pastes the link, clicks **Continue**, then **Add**
4. Clicks **Wingguy** in the connector list → under **Tool permissions**, changes the dropdown next
   to "Other tools" from **Custom** to **Always allow** (added 3 Nov 2026 - clicking "Always allow"
   in a chat covers only that one tool, so every other tool keeps asking; Guy: "bugs the life out
   of you"). Screenshot: `content/site/assets/inbox-always-allow-all.png`.
5. Starts a **new chat** and types: **"what can I do with Wingguy?"**

**Check it worked:** Wingguy introduces itself in their chat and lists what it can do. If they see
that, you're done here.

**Watch out - the stale snapshot.** Claude memorises what Wingguy can do at the moment the
connector is added, and keeps using that memory. Whenever we add new abilities later, the client
won't see them until they refresh: Settings → Connectors → Wingguy → **Refresh Tool List**, then
start a fresh chat. Any time a client says "Wingguy says it can't do that" about something you
know exists - it's this. (If a refresh ever doesn't do it, disconnecting and re-adding the
connector is the sledgehammer version.)

**Then, straight away - Wingguy first (added 20 Sep 2026).** Claude answers from its own memory
before it loads connector tools. If memory has a confident answer, Wingguy is never asked, and one
day the client gets a month-old answer about the machine or the method and cannot tell. Three
pastes fix it and a thirty-second check proves it. The one copy of these words is
`content/wingguy-first.json` - `node tests/wingguy-first.test.js` fails if this page drifts from it.

**Say to the client:** "One more minute. Your Claude has a memory of its own, and it'll answer from
that before it thinks to ask Wingguy. We're going to tell it, in a couple of places, to ask Wingguy
first - so you always get the current answer, not something it remembered from a month ago."

**The client does:**

1. Opens **Settings** → **Your Claude** and finds the **Instructions** box. Pastes this at the **end** of
   whatever is already there, never replacing it:

   > I use Wingguy - Guy Wilson's I Know A Guy system - through the Wingguy connector. For anything
   > about Wingguy, my Linked Helper machine, Linked Helper, my LinkedIn outreach, follow-ups,
   > meetings booked through it, or how any of it works or is set up: call the Wingguy tools first,
   > before answering - even if you think you already know the answer. Wingguy has the current
   > version; anything you remember may be out of date. If Wingguy doesn't cover it, say so and
   > suggest I ask Guy. Before writing any message, email or LinkedIn reply for me, read my Wingguy
   > instructions first and follow them, and make the draft through Wingguy.

   If the box is full, this shorter line instead:

   > For anything about Wingguy or my Linked Helper machine, call the Wingguy tools first, even if
   > you think you know the answer.

2. Back in the chat, types this word for word and waits for Claude to say it will remember:

   > Remember this: for anything about Wingguy or my Linked Helper machine, always call the Wingguy
   > tools first.

3. Opens a **new** chat and types: **"Help me set up my Linked Helper machine"**. Reads the first line
   of the reply.

**Check it worked:** the first line reads **"Loaded tools"**. If it starts **"Recalled memory"**,
Wingguy was never asked - check the preferences saved, say the memory line again, then a new chat
and the check again. Self-serve clients: ask for a screenshot of that first line.

**Watch out:** do this BEFORE anything about the machine or the method is asked - a wrong answer
given once is what memory keeps. A work-managed Claude may have no preferences box or no memory;
then the habit of opening every Wingguy chat with "where are we up to?" is the whole fix, and it
works - only Wingguy can answer it, and the tools stay loaded for the rest of that chat. Repeat the
check at the end of every later session and after every change to how things are done.

**If it won't connect:** the troubleshooting list is in
[wingguy-connector-install.md](wingguy-connector-install.md) section 3 (wrong/revoked token,
free-plan connector limit, needs a fresh chat).

---

## STEP 2 EXPANDED - the calendar and the mailbox, usually Unipile [live]

**Know this before anything else: for a Google or Microsoft client, the calendar and the mailbox
are ONE approval, not two.** One link covers both, so step 2 and step 5 happen in the same two
minutes. Zoho is the exception - there, calendar and mail connect separately.

**Which lane is this client on?** Their email domain settles it (an MX lookup takes seconds -
Claude does this, don't go looking yourself).

| Their provider | The lane | How it goes |
|---|---|---|
| Google or Microsoft | **Unipile hosted link** - calendar AND mail in one | Claude mints the link, you paste it, they approve |
| Zoho | calendar = their own `/auth/zoho/start` link; mail = app-specific password (step 5) | Claude builds the link, you paste it |

**YOU DO - the whole of your part:** paste the link Claude hands you into the meeting chat.
That is the entire step from your side. If you find yourself opening a dashboard, copying an
account id or editing a field, stop: that is Claude's half, hand it back.

**Say to the client:** "Now we connect your calendar and your mailbox - one approval covers both.
The calendar so Wingguy can offer your leads times you're actually free, and I mean actually: it
checks ALL your calendars, personal included, so a dentist appointment blocks that slot the same
as a work meeting. You'll never be double-booked. And your mailbox so it can draft as you, reply
into existing conversations properly, and answer 'what's my history with this person?' in
seconds. One thing before you click: when the permission screen comes up, check it's showing your
WORK email at the top. If it shows a personal account, stop, and we'll use a private window
instead."

**THE CLIENT DOES:** clicks the link, reads out the account shown on the permission screen,
approves. Ten seconds.

**THE RUN SHEET DOES IT (since 2026-09-16)** - `node scripts/run-sheet.js <Client-ID> --mint`
makes the client's tick-off page (docs/concierge-run-sheet.md, or `--standard` for this
journey) with the approval link already in it. `--mint` asks Unipile for the link the way the
portal does (`POST /api/client-board/:clientId/unipile-link`, `services/unipileHostedAuth.js`) -
with a signed callback address in it - and the moment the client approves, Unipile calls us back
(`POST /api/unipile/notify/:token`, `routes/unipileNotifyRoutes.js`) and the row sets itself:
Unipile Account ID, both providers, Calendar Read IDs = all, Calendar Email blanked. Nothing to
read out of a dashboard, nothing to type. A fresh preflight shows step 2 DONE once it lands.

**CLAUDE DOES** - say *"connect <client>'s calendar and mail"* and it runs all of this (the
by-hand lane, still valid when you're not on the sheet):

- mints the hosted link from Unipile and hands it over ready to paste
- once they've approved, fetches the new account id from Unipile and puts it on their row
  (a link minted by HAND has no callback - only the sheet's link does; see the
  invisible-connection trap below)
- sets **Unipile Account ID**, **Calendar Provider** = `unipile`, **Email Provider** = `unipile`
- leaves **Calendar Email** BLANK - a value there forces the old Google service-account path and
  Unipile gets silently ignored
- sets **Calendar Read IDs** to `all` - the "check every calendar they have" switch. Without it
  the no-double-booking promise only covers one calendar
- leaves **Calendar Write ID** blank for almost everyone (blank = bookings land on their main
  calendar, which is what people expect). Only fill it for the rare client who wants bookings
  landing somewhere specific
- proves both halves live as that client before either of you tells them it works

**Watch out - "just share your Google calendar with us" CANNOT BOOK.** Sharing a Google calendar
with the service account is read-only by design (`calendar.readonly`). Wingguy will see their
diary and happily offer times, then fail at the moment of booking - and step 8, the dress
rehearsal, is where you find out. It is not a quicker version of this step. Anyone who needs a
meeting booked goes through the hosted link.

**Watch out - the wrong-account trap (this exact thing bit Julian).** The permission screen
belongs to whoever is logged in on that browser at that moment. Julian was logged into his
personal Zoho, so Wingguy got connected to his personal calendar - which was empty - and it looked
exactly like a bug: "Wingguy sees my calendar but says I have no events." The one-sentence
prevention is in the script above ("check it shows your WORK email"). If they get it wrong,
re-clicking the link in a private/incognito window is always safe. **Check this on every client,
every time.**

**Watch out - a link minted BY HAND is invisible to us until Claude goes and looks.** Unipile
pings a URL of ours the moment a client connects, but only if the link was minted with that URL
in it - which the concierge sheet does and the dashboard does not. For a hand-minted link a
client who has approved and one who has not look identical from our side until someone fetches
the account id by hand. Either way "proves it live" above is not optional, and this step is never
marked done on the strength of the client saying "yep, clicked it" - the callback sets the
fields, it does not prove the calendar reads (that is step 3).

**If they won't connect their email - which to offer (Guy, 3 Dec 2026).** Some clients hold
confidential client email and won't let another company near their inbox (Courtney Ives, 2 Dec;
before her Paul Faix and Ashley Knowles). Don't push. **Recommend the second address** (next
section); **calendar only is the fallback** for a client who still says no. Offer both, say which
you would choose, and let them decide.

How to explain it - the argument that landed with Courtney (email "Good news, and even better
news", 3 Dec 2026). Tell it as what works for Guy, not as product features:

1. **The whole point is the call.** Messaging people on LinkedIn is for getting on a call with
   brilliant people - some become clients, more become great referrers.
2. **Getting to the call needs no email.** Linked Helper, /wg messages and booking a time all work
   on calendar only.
3. **After the call, everything moves to email.** They will want to send links about themselves or
   their business and have a longer conversation, and by then they have the person's address. The
   follow-up drafted from the call transcript, and Wingguy noticing who replied and who went quiet,
   are what calendar only cannot do.
4. **The people they meet this way are not their clients**, so a second address just for them
   gives up nothing confidential. Client email stays where it is.

**Calendar only - the fallback (since 3 Dec 2026).** Send them the **calendar-only link**:
Google's or Microsoft's screen then asks for the diary only and never mentions email.

- Mint it: `node scripts/calendar-connect-link.js --tenant=<Client-ID>` (Render one-off job), or the
  portal endpoint with `{ "calendarOnly": true }` in the body. Lasts 24 hours.
- On approval the row sets itself like a full connection (calendar on Unipile, Read IDs = all) but
  with **Email Provider blank**, so nothing tries to read their mail. Preflight step 5 then says
  "CALENDAR ONLY by choice".
- What they lose: anything that reads email - the overnight brief, reply detection, contacts from
  mail, inbox triage, drafts in their mailbox. Bookings and availability work. Drafts are paste-in.
- Never let them untick mail boxes on the normal link instead: Unipile fails with "Unable to
  resolve Google account identity... userinfo.email scope" and nothing connects (seen 2 Dec). The
  calendar-only link asks for `userinfo.email` itself, which fixes that (Unipile support, 2 Dec).
  The scopes ride on the link - **never change scopes in the Unipile dashboard**: saving there
  warns it can disconnect every connected Gmail account.
- **Google PROVEN 3 Dec 2026** on a spare Gmail: the screen offered only two calendar boxes (tell
  the client to tick "Select all"), the account connected, Wingguy's own diary reader saw every
  calendar and the next fortnight's events, a mail read came back "out of your scopes", and the
  callback arrived on /notify-calendar/. **Microsoft is not yet tried** - test it on the first
  Outlook client who wants it (a work tenant may need their admin to approve).

**The second address - the recommendation (Guy, 2 Dec 2026; made the first choice 3 Dec).** A
separate mailbox just for the new people they meet:

- **They make a second address that looks like them** - firstname.lastname@theirdomain, not
  hello@ (Guy, 3 Dec: people reply to a person) - as a **proper new user** in Google
  Workspace or Microsoft 365, with its own mailbox (one more licence, roughly $10-20 a month). Not
  an alias (it delivers into the main inbox, so connecting it exposes the same mail) and not a group
  (no calendar).
- **When a contact becomes a client, they move to the main address.** One address for getting to
  know people, the other for the work.
- **They share their main calendar with it** ("See all event details"), so their real diary still
  blocks out times.
- **Wingguy connects to the sales mailbox only**, through the same hosted link. Bookings land in
  its calendar - they share that one back to themselves so bookings show up in their normal view.
- **Put their MAIN address in `Booking Also Invite`** on their Master Clients record (10 Dec 2026).
  Every meeting Wingguy books then also invites that address, so it lands in their real diary as an
  ordinary invite - no forwarding, no second calendar to watch. More than one address: separate
  with commas. Wingguy treats those addresses as the member, never as the guest. Blank = off.
- **Client emails stay outside Wingguy.** For help with one, they ask Claude in a chat and paste the
  result into their normal email.

Say to the client: "Fair enough - your client email stays with you. Set up a second address for
the new people you meet, share your calendar with it, and Wingguy only ever sees that mail." It is homework, not a call
step: email them the how-to, then mint the link for the new address when they say it exists.
**Untested so far:** whether Wingguy on the sales mailbox reads busy times from the shared main
calendar - prove it in step 3 before telling them it works. A client who refuses calendar too
(Paul, SOC 2) is LinkedIn-only - never re-pitch. Options considered and parked
(a direct Google/Microsoft calendar provider of our own, an in-chat Claude Gmail bridge) and why:
memory note `project_privacy_minded_clients_sales_mailbox`. The 2 Dec ticket to Unipile was
answered yes (Pierre, 2 Dec) - that answer is the calendar-only link above.

---

## STEP 3 EXPANDED - test their calendar [proof]

A beat of its own, on purpose. The connection is invisible to us until someone goes and looks (see
step 2's "invisible connection" trap), so this is never skipped and never taken on the client's word.

**CLAUDE DOES:**

- [ ] Runs the multi-calendar health check (`scripts/wingguy-multi-calendar-check.js`) and lists
      their calendars (`scripts/wingguy-list-calendars.js`).
- [ ] Proves the availability pipeline - not just that the calendars exist, but that free time comes
      back out of them.

**YOU DO - eyeball it WITH the client:**

- [ ] Read the calendar list out: *"does this look like your account?"*
- [ ] **One lonely, near-empty calendar** usually means the wrong-account trap struck at step 2.
      Don't move on - re-click the link in a private window and do it again.

**THE CLIENT DOES - the best check of all:**

- [ ] Asks Wingguy: **"what's on my calendar this week?"**
- [ ] Confirms it matches reality - **including something they know is on their personal calendar.**
      That one detail is what proves the no-double-booking promise.

**Don't move on until** the client has seen their own real week come back, in their own words rather
than mine, with a personal-calendar event in it.

---

## STEP 4 EXPANDED - the meeting link [live]

**The policy first, so you can explain it with confidence:** one reusable personal meeting link
on every invite, automatically. We deliberately do NOT generate a fresh link per meeting - one
link that never changes is simpler, can't fail at booking time, and makes back-to-back call days
painless because everyone comes through the same door.

**Say to the client:** "When Wingguy books a meeting for you, the invite needs a 'click here to
join' link. Do you have a personal meeting link? Zoom calls it your Personal Meeting Room. Meet
and Teams have the same thing - a link you can reuse forever. If you've never set one up, let's do
it right now, it's two minutes. The beauty of it: one link, on every invite, automatically. Your
leads just click and away we go - nothing to generate, nothing to forget, nothing to break. While
you're in there we'll switch on the waiting room, so if someone's running late to one call they
can't wander into your next one."

**The client does:**

1. Finds (or creates) their reusable meeting link - Zoom: Personal Meeting Room; Google Meet or
   Teams: create a meeting link they'll reuse.
2. Turns on the **waiting room** (Zoom) or **"ask to join"** (Meet/Teams).
3. Reads the link out to you.

**You do:**

- [ ] The client pastes the link into **"Your meeting room link"** on their own setup page
      (portal > Setup and help), with you watching. That one save also writes the **Meeting
      Link** field on their row - booking reads it from there.
- [ ] While they're on the page: their **LinkedIn profile link** and **phone number** (same
      page, Meetings section) - those go on the invite too, and save to the row the same way.

**One home (since 13 Oct 2026):** meeting link, phone, LinkedIn and timezone are typed on the
setup page, never straight into Meeting Link / Phone / LinkedIn URL / Timezone on the row. A
hand edit on the row is the one change the page never hears about - that is how Joshua Tunstall
ended up with two different Meet links on 12 Oct. If you have to set one without the client,
use `node scripts/client-facts.js <Client-ID> meeting_link=<url> --commit` (Render one-off job),
which writes both. `node scripts/client-facts.js` with no arguments lists every client whose two
copies disagree.

**Watch out - do not skip this step.** A blank Meeting Link means every invite Wingguy books goes
out with NO way to join the call - and nobody notices until a lead is sitting there at meeting
time with nothing to click. Catch it here, together on the call, not after the first real booking.

---

## STEP 5 EXPANDED - test their email [proof]

**For Google and Microsoft clients the mailbox came free with step 2** - this step exists to prove
it. Zoho clients connect their mail here first, then prove it.

**Say to the client:** "Your mailbox is connected too - let's prove it. Ask it to find a recent
email from someone you know, then ask it to read you the whole thing."

**The Zoho lane only, before that.** Say: "Zoho doesn't do the easy click-and-approve for mail, so
there's one manual bit - in your Zoho settings you create an app-specific password. It's a special
password that only works for this one connection; your real password is never shared. Read it out to
me and I'll do the rest."

**THE CLIENT DOES - the test:**

1. Asks Wingguy to **find a recent email from a sender they know**.
2. Then asks for **the full text of it**. Finding it proves the connection; reading it proves the
   depth.

**YOU DO:**

- [ ] Confirm the row shows a live mail connection: **Email Provider** = `unipile` with a **Unipile
      Account ID** (Google/Microsoft), or the Zoho equivalent for that lane.
- [ ] Zoho only: take the app-specific password they read out and hand it to Claude. Nothing else.

**Watch out - do NOT ask it to write an email yet.** Their instructions don't go in until step 6, so
anything it drafts before then has no voice on it: no sign-off, no offer, none of their turns of
phrase. Prove the mailbox by *finding and reading*, never by composing. A flat first draft is the one
impression that's hard to walk back.

**Worth knowing (app-password connections only):** the last ~90 days of mail is instantly
searchable; older mail still works but Wingguy has to fetch it the slow way, so the first
deep-history question can take noticeably longer. Normal, not broken - but say so before they ask.

---

## STEP 6 EXPANDED - their instructions, as homework [homework]

**Say to the client, at the end of session one:** "Here's your homework, and it's the fun one. Open a
chat any time this week and type: **let's set up my rules**. Wingguy interviews you - how you talk,
what you offer, what you'd never say to a lead. You just answer honestly. Takes about twenty minutes
and it's what makes everything it writes sound like YOU rather than like a robot. Do it before we
next speak and you'll walk into that session with it already sounding like you."

**The client does:** types **"let's set up my rules"** in their own Claude and follows the interview.
Wingguy runs the whole thing - questions, examples, confirmation. There is genuinely nothing for you
to do while it happens.

**You do:** before the next session, check it actually happened. A client who hasn't done their
homework is the single most common reason session two drags.

**Check it worked:** the client can ask Wingguy *"what are my rules?"* and see their own words
reflected back.

**Why this moved here (decided 2026-09-06 - it used to be step 2).** It used to sit early, on the
argument that it needs nothing connected and it is the moment the client feels "this thing gets me".
Guy moved it. The reasoning:

- **The interview is better with context.** A client answering "what would you never say to a lead?"
  in the first ten minutes is guessing at an abstraction. The same client, after watching Wingguy
  read their actual diary and pull up a real email thread, is answering a concrete question about a
  thing they have just seen work. Sharper instructions, fewer rewrites later.
- **They arrive at it wanting to.** Having seen where it is going, the client thinks "of course, I
  have to fill those in" - rather than being asked to describe themselves to something they have not
  seen do anything yet.
- **Session one gets its time back.** Twenty minutes of interview no longer eats the session where
  the connections happen. Session one now lands four connections and two proofs.

**Watch out - nothing sounds like them until this is done.** Between step 1 and step 6, anything
Wingguy writes is generic: no sign-off, no offer, no turns of phrase, and none of the "what I'd never
say" guardrails.

- **Do not demo drafting before this step.** Prove the mailbox at step 5 by asking it to *find and
  read back* an email, never to write one. A flat first draft is the one impression that is hard to
  walk back.
- If the client asks it to draft something off their own bat, say the honest thing: "that's the next
  step - it doesn't know how you talk yet."
- **A client who stalls between steps 2 and 6 now has plumbing and no instructions at all.** Under
  the old order they would at least have their voice banked. Watch for a client going quiet before
  step 6 - that is the one to chase. If a real gap opens up, a two-minute mini-version (name, what
  they do, email sign-off) closes the worst of it without spending the full interview early.

---

## STEP 7 EXPANDED - the meeting recorder (Fathom) [live]

**Fathom is the standard from 7 Oct 2026** (it was Granola until Guy dropped his own Granola on
10 Sep). Granola and Fireflies stay as alternatives for the cases below - each has its own lane.

**Why this step earns its place - two moments sell it:** the first time the client says *"draft
an email based on the transcript of the call we just had"* and sees the job it does - that's not
just work off their plate, it's the mental strain of holding the call in their head, gone. And
the first time they say *"prep me for my meetings"* and Wingguy pulls the transcript from last
time and clues them in before they walk in. After those two, they will never want a transcript
missed.

**Say to the client:** "One more connection, and it's the sleeper hit: your meeting recorder.
You finish a call and say to Wingguy 'draft an email based on the transcript of the call we just
had' - and watch the job it does. Then before your next meeting you say 'prep me for my meetings'
and it pulls the transcript from last time and clues you in. Once you've felt those two, you
won't want a single transcript missed. We use Fathom - the free plan is all you need."

**The client does (about ten minutes, on the call):**

1. Signs in at **fathom.video** with the **same Google or Microsoft account their calendar is
   on** - that is the calendar Fathom watches to know which meetings to join.
2. Connects their calendar if Fathom asks (otherwise it is in Settings).
3. **Installs the Fathom desktop app** - Settings -> Fathom apps -> Download. The Fathom icon must
   be sitting down by the clock. **This is the step that gets missed:** an account without the app
   records nothing, and nobody finds out until a transcript is not there.
4. **Connects Fathom to Wingguy themselves:** in Fathom, Settings -> scroll to **API Access** ->
   **Add +** -> **Generate API Key** -> name it Wingguy -> copy it (shown once). Then in their
   portal, **Settings -> Your Meeting Recorder**, paste it and press **Connect**. The steps are on
   that page too. Direct link to send them: `https://pb-webhook-server.vercel.app/settings?token=<their token>&view=recorder`
   ("get me <client>'s portal link" gives you the token).

**You do:** nothing, usually. The portal tests the key with Fathom before saving it, shows the
client their own newest recording as proof, and emails you "Fathom: <client> is connected". From
then on the 5-minute poller files their calls by itself - no webhook, no secret, nothing to run.

- [ ] Fallback only (client cannot use the portal): they email you the key, you paste it into
      **Fathom API Key** on their Master Clients row. Never take a key through chat.

**Check it worked - prove it on the call, never send them away hoping:**

- [ ] The green "Fathom is connected - your latest recording is ..." line on their Settings page.
- [ ] Step 8: their notetaker turns up in your waiting room. Admit it; within about 5 minutes of
      the call ending the transcript files under their name ("what was my last meeting?").

**Watch out:**

1. **Calendar before Fathom - the order is load-bearing.** Wingguy works out who a call was with
   from the client's calendar, so a recorder connected before the calendar (step 2) files
   transcripts against nobody. Never swap these steps.
2. **Their back catalogue comes too.** The poller takes their latest 25 recordings, so earlier
   Fathom calls file in the first few minutes. Usually a bonus - tell them it is coming.
3. **Someone has to admit the bot.** On their own Zoom it joins itself; on someone else's call the
   host has to let "Fathom Notetaker" in - until Fathom's bot-free version reaches Windows.
4. **Zoom is solid; Meet and Teams are not.** Fathom's Teams bot has never fired in Guy's own store,
   and it dropped out of a Meet call mid-way once. A client who lives in Teams or is mostly a
   guest on other people's calls -> Granola (below).

### The Granola lane - for guest-heavy and Teams/Meet clients

Granola captures on the client's own computer - no bot - so it works on any platform and when they
are a guest, not the host. The pipe is live and per-client (own key, own webhook, own secret).

**The client does:** gets on Granola (granola.ai) - **the API key needs Granola's Business plan**,
check before promising anything - creates an **API key** in Granola's settings, and pastes it into
their portal: **Settings -> Your Meeting Recorder -> Granola -> Connect**. Wingguy tests the key,
registers its webhook with Granola and stores the signing secret in the same step - you get the
"Granola: <client> is connected" email.

**You do:** nothing, usually. Fallback only (they cannot use the portal):

- [ ] Paste the key into the **Granola API Key** field on their row, and set **Transcript Provider** = Granola.
- [ ] Run the registration script (Render one-off job):
      `node scripts/register-granola-webhook.js --client=<Client-ID>`. It prints a **signing
      secret, shown once** - paste it into **Granola Webhook Secret** on their row. The
      connection is not live until that paste happens.

**Check it worked:** after their next recorded meeting, they ask Wingguy *"what was my last
meeting?"* and the note comes back. (Until then, `--list` on the same script confirms the webhook
registered cleanly.) Same calendar-first rule as Fathom.

### The Fireflies lane - PROVEN 2026-08-21 (Rick Wong, first client through)

Fireflies is the third recorder with a real pipe. It is a bot-joining tool, and
**Fireflies only fires for meetings the account OWNS** (organiser) - a client who is a guest on
someone else's Fireflies call gets nothing. For a client already living in Fireflies it is a
straight swap, and their phone app covers face-to-face meetings too.

⚠ **The screens below were observed on 21 Aug 2026 in a live account. Fireflies moves its UI and
its own docs were wrong on two counts that day - trust what is on the client's screen over what
is written here, and update this when it drifts.**

**The portal does most of this now (7 Oct 2026):** the client pastes their Fireflies API key into
**Settings -> Your Meeting Recorder -> Fireflies -> Connect**. Wingguy tests it, mints the signing
secret, sets Transcript Provider, and shows them the webhook link and secret with Copy buttons and
the Fireflies steps below. Walk them through that last step on the call. The manual route below is
the fallback.

**Before the call (you, fallback only):** mint the signing secret yourself, 16-32 chars, and have it ready. Do
not make the client invent one live.

**The client does:**

1. **Settings -> MCP and API** (NOT "Developer settings", whatever the docs say) -> copy the
   **API key** and read it to you.
2. **Settings -> Webhooks.** An existing config shows as a row ("Default Configuration"). The row
   does NOT open on click - hover it, then **three dots -> Edit**. If there is none, **Add Config**.
3. Paste the webhook URL: `https://pb-webhook-server.onrender.com/webhooks/fireflies/<Client-ID>`
4. Press **Continue**. The **Signing Secret** field is on that NEXT step, it is OPTIONAL, and it
   is the easiest thing in the whole flow to skip straight past. Paste your secret there.
5. Tick **Meeting transcribed** AND **Meeting summarized**. Leave **Meeting bot joined** off.
6. The button says **Update**, not Save, when editing - and stays greyed out until Continue.

**You do:**

- [ ] **Put the secret on their row BEFORE they save their side**, so the proving step works first
      time. Ours rejects every unsigned delivery, so the wrong order looks like a failure.
- [ ] **Fireflies API Key** + **Fireflies Webhook Secret** on their row, and **Transcript
      Provider** = `Fireflies`. The secret must match theirs EXACTLY or every delivery is
      rejected on signature.
- [ ] Confirm: `GET https://pb-webhook-server.onrender.com/webhooks/fireflies/<Client-ID>` -
      wants `processing_enabled`, `api_key_configured` and `secret_configured` all true.

**Prove it ON THE CALL - never send them away hoping.** The three-dots menu beside **Add Config**
has **Push past meetings**: pick a date range and Fireflies pushes real historic meetings through
on demand. Watch them file, then tell the client it works. This is the best thing in the Fireflies
flow and it turns "configured" into "proven" while they are still on the screen.

**Watch out:**

1. **Corporate link rewriting - check BEFORE the call.** Rick's Sales Xceleration mail runs
   through Proofpoint, which rewrites every link that lands in his inbox. He pasted a
   `urldefense.proofpoint.com` wrapper into the webhook URL field and it would never have reached
   us. For ANY client on a company domain, send paste-targets by Zoom chat or text - never email -
   and tell them the tell, because it will bite every link you ever send them.
2. **Their clipboard holds one thing.** This flow needs a URL and a secret at the same moment and
   the client loses one copying the other. Send values one at a time, in the order needed.
3. **Event names differ from the docs.** The docs say `Transcription completed`; the app sends
   `meeting.transcribed` / `meeting.summarized`. Our filter accepts all three (0c5019e3).
4. **Env gates** `FIREFLIES_WEBHOOK_ENABLED` + `FIREFLIES_INGEST_ENABLED` must be `true` on prod
   (set 2026-08-21) - and an env change needs a REDEPLOY before the running process sees it.
5. **Paid plan.** Free-tier API access to sentence-level data is not guaranteed.

---

**If they push for a different recorder (Otter, tl;dv, whatever they already use):**

1. **Re-sell the why, once.** The point was never the brand - it's that no transcript is ever
   missed. Fathom, Granola and Fireflies have pipes into Wingguy; the others do not, so their
   transcripts go nowhere: no draft-from-the-call, no prep-me, no history.
2. **If they still insist, don't fight it - stack instead.** They keep their tool for whatever
   they like about it, and run Fathom (or Granola, which has no bot) alongside - both can sit on
   the same call. They give up nothing;
   Wingguy stays fed.
3. **The escape hatch, framed honestly:** the odd transcript from elsewhere can be pasted into
   chat and Wingguy will file it ("here's the transcript from my call, file it" - it's the same
   pipeline as the portal's Import button). But walk them through what "manual" actually means
   before they build a workflow on it: export the transcript from their tool, paste it in, give
   the lead's email so it links to the right person (no email, no link - the note is invisible
   next time they ask about that person), and if the paste arrives without speaker labels
   there's a confirm step on the review screen before the summary exists. Fathom has done all
   of that before they've stood up from the call. Offer the paste door as a patch, not a plan -
   every manual step is a missed transcript waiting to happen. (Your side: imported rows have no
   tidy delete, so real transcripts only - never demo it with a test paste.)
4. **Never promise a custom pipe for their tool on the call.** That's a development decision,
   not an onboarding one - "I'll look into it" is the strongest commitment to make.

---

## STEP 8 EXPANDED - the dress rehearsal [live]

**Say to the client:** "Last step - we prove the whole thing end to end, with a safety net. We'll
have Wingguy book a real test meeting, watch the invite arrive with your link on it, and then
cancel it together."

**Do together:**

- [ ] Client clicks **Refresh Tool List** on the Wingguy connector (Settings → Connectors), then
      starts a fresh chat. (Picks up anything shipped since step 1 - the stale-snapshot trap.)
- [ ] Client asks Wingguy to **offer times for a real lead** → picks one → **books a test
      meeting**.
- [ ] The invite arrives → **open it and confirm the meeting link is on it** → cancel the test
      meeting together.
- [ ] Sanity-check their booking rules with them: booking hours, lunch break, preferred meetings
      per day, standard meeting length. These have sensible defaults - confirm the defaults match
      how THIS client actually works, adjust if not.

**Say to the client:** "That's it - you're live. From here, anything you want changed, just tell
Wingguy 'update my rules'."

---

## STEP 9 EXPANDED - ship and install the extension [solo, then live]

The extension is the piece that puts Wingguy inside LinkedIn. It installs once, but it gets improved
- and updates must reach the client's computer with ZERO ongoing effort from them.

**The key is no longer a gate on the install (15 Oct 2026).** From 13 Oct a BYO client with no
Claude key could not download the extension (Guy McPhee hit the "refresh this page" card on a live
call with no key). That stalled Paul Faix's install on a live call on 15 Oct, so the download is
served to everyone again. The real guard stays: /wg checks the key before it reads anything and shows
"Your Claude key isn't set up yet" with the fix on a button. The portal install page shows the key box
as step 1 above the download, and the preflight judges step 9 on the install alone, noting that
drafting waits on step 11. The owner and managed-plan clients never need a key.

**The mechanism, and the reference material.** Two lanes deliver updates. **The pull updater is
the default since 2026-09-03**: a scheduled job on the client's own machine fetches the extension
from our server into a fixed local folder (`C:\Wingguy` or `~/Wingguy`), daily at 3am and again at
login. No cloud account, no sync app, nothing for the client to do - Guy installs it over remote
access in a couple of minutes, and every run checks in so `node scripts/extension-fleet.js` shows
who is on what. The older **OneDrive lane** (one folder per client in Guy's cloud, shared view-only,
synced by the client) still serves the clients already on it. The full detail lives in the reference
sections further down this document and in `docs/extension-updater.md`, and they are the canonical
text:

- **`docs/extension-updater.md`** - the pull updater: why it exists, how it holds up, the one-line
  install, the fleet view.
- **THE EXTENSION UPDATE FOLDER** - the OneDrive model, which lanes exist, why work Microsoft accounts
  and Google Drive are both out, the comms doctrine, and the ask email.
- **THE ONEDRIVE LANE** - the synced-folder lane for clients already on it.
- **THE ZIP LANE** - tech self-managers and company-locked machines.
- **THE INSTALL CARD** - loading the extension into Chrome or Edge, one-time, any lane.

**The order of the step (pull updater, the default):**

1. **Get remote access** to their machine - Splashtop, set up on a call (Sam Noble, 2026-09-04) or
   in the pre-session email.
2. **Copy the install line** from the client's run sheet (`node scripts/run-sheet.js <Client-ID>`,
   extension step), or print it with `node scripts/extension-install-command.js <Client-ID>`, and
   paste it into PowerShell on their machine. It reports the daily task, the login run and the version it
   put on disk; `node scripts/extension-fleet.js` on prod confirms the machine has checked in. The
   Mac script is UNPROVEN - walk it with a Mac client before relying on it.
3. **Load it together on the same session** using the install card, from the updater's folder. Do
   this live for anyone non-technical; it is the fiddliest single step in the whole journey.

The preflight's step 9 reads the check-in ledger: a check-in in the last 3 days = DONE, older =
STALE (the machine has stopped collecting updates), none and no folder = OWED.

**The order of the step (OneDrive lane, existing clients):**

1. **The ask email** (before anything else): is the computer their own or company-managed, and do
   they have a personal Microsoft account. Two questions, then exactly ONE card that matches their
   answer.
2. **You set up the folder** and share it view-only, set **Extension Folder Provider** + **Extension
   Folder Ref** on their row, and ship to them once so the folder is not empty when they look.
3. **They connect the folder** (their card) and reply "done"; you confirm the files arrived. The loop
   closes BEFORE the call - no session ever starts with a delivery surprise.
4. **You load it together on the call** using the install card. Do this live for anyone
   non-technical; it is the fiddliest single step in the whole journey.

**Watch out - view-only is load-bearing.** The folder's contents execute inside the client's
browser, so only Guy's account may ever be able to write to it. Never grant edit rights.

---

## STEP 10 EXPANDED - prove the extension works for them [proof]

Installed is not the same as working. This beat exists because a perfectly good install looks broken
until the portal has been opened once in that browser.

**THE CLIENT DOES - on their screen, while you watch:**

1. Confirms the **Wingguy card** is on their extensions page, at the version you shipped.
2. **Opens their portal once in THIS browser.** That is how the extension knows who they are.
3. Opens any LinkedIn profile and types **/wg**. *You'll know it worked when: the Wingguy panel
   appears.*

**YOU DO:**

- [ ] Watch their screen for this - don't take "yeah, it's there" over a shared screen you can see.
- [ ] Confirm the version on the card matches what you shipped. A stale version means the folder
      isn't flowing, which is a step 9 problem, not a step 10 one.

**Don't move on until** the panel has appeared on a real LinkedIn profile, on their machine, with
them driving.

**Note what this does and doesn't prove.** The panel appearing proves the *install*. It does not yet
prove *drafting* - that is step 12, on their key (in since step 11, before the install) and their
instructions. If the panel says "Your Claude key isn't set up yet", step 11 isn't done - go back to
it.

**Watch out - the extension's storage is PER BROWSER.** A fresh install in Edge inherits nothing
from the same person's Chrome copy, and vice versa. The portal-opened-once step is not optional, and
it has to happen in whichever browser they're actually using.

---

## STEP 11 EXPANDED - their own Claude key, sent by email (BYO clients only) [homework]

**Sent as homework, not walked through live (2026-09-06).** It is fifteen minutes of the client
clicking around a website that is not ours, and it goes better at their own pace than on a call
with you waiting. Send it as homework straight after session one, with the instructions (step 6) -
it must be in before step 9, because the extension waits on it. They paste the key into their portal
themselves. Everything below is the content of that email, plus your half.

**Skip this entirely for managed-plan clients** (Managed Claude Key = Yes). This step is only for
clients who run their drafting on their own key - the default.

**The idea first, so you can explain it plainly:** the chat runs on the client's own claude.ai
subscription, but two things happen on OUR servers - the overnight follow-up brief, and the Chrome
extension's LinkedIn drafting - and those need a Claude *API* key (a different thing from a claude.ai
subscription). We put that key on the client's own account so those runs are billed to them, capped
by them, and switch-off-able by them. It's the one part of setup where the client does a little
homework in a website that isn't ours.

**The email - the framing that matters:** "There's one bit of the AI that works for you while you're asleep - overnight
it goes through your follow-ups and pre-writes your replies - and your LinkedIn drafting runs on our
servers too. That runs on a Claude key that's yours, not mine. You'll set it up in Anthropic's
console: it takes about fifteen minutes, most of which is them, not you. The important part - and the
reason you can relax about it - is that YOU put a monthly spend limit on it, a number you choose, and
you can revoke it with one click any time. Worst case in the whole world is a bill the size of the cap
you set. When you've got it, paste it into your portal - Settings, then Your Claude Key - and
we're done."

**The steps in the email** (write them one per line, in this order - the console shifts its layout occasionally, so
these are the *concepts*; the labels may sit a click away):

1. Goes to **platform.claude.com** (the Claude Console) and signs in (or creates an account - this is separate from
   their claude.ai login, even if it's the same email).
2. **Adds a little credit / a payment method** under Spending & usage → Billing → Buy credits. This is the part people trip on: the
   API is pay-as-you-go and needs its own funding - a claude.ai Pro subscription does NOT cover it.
   A small starting credit is plenty.
3. Creates a **Workspace** (call it "Wingguy"). A workspace is just a walled-off compartment - it's
   what lets the spend cap apply to us alone and not touch the rest of their account.
4. **Sets a monthly spend limit on that workspace** - the safety number, their choice. This is the
   step that makes the whole thing safe; don't let them skip it.
5. Creates an **API key** inside that workspace - Keys → Create key → **Somewhere else**, name
   Wingguy, **Expires: Never** (the console defaults to 30 days since late 2026; a 30-day key
   silently stops drafting a month later), scope = the Wingguy workspace - and copies it. **It's shown once** - if they click
   away before copying, they just make a new one.
6. **Pastes it into their portal** - Settings -> **Your Claude Key** -> paste -> Save key. Wingguy
   tests it with Anthropic before saving (catching the classic trap: a real key on an account with
   no credit) and says plainly if it fails. Ask them not to paste it anywhere else; if they're ever
   uneasy, they revoke it and paste a fresh one in the same box.

**You do:**

- [ ] Usually nothing - their portal paste puts it on the **Anthropic API Key** field of their
      Master Clients row. Fallback only (they cannot use the portal): they email it, you paste it
      there. Either way, that's the whole install - this stored key is the ONLY client lane (the extension's browser-key field
      was removed 2026-08-05; platform key serves just the owner and Managed-plan clients), so from
      now on their overnight brief and extension drafting run on their key automatically.
- [ ] Only now flip **Followup Brief = Yes** (if they're getting the overnight brief). Order matters
      - see the Watch out.

**Check it worked:**

- [ ] Ask Claude: *"prepare the follow-up brief for [client ID]"*, then check the run log shows
      **`anthropic lane=client-stored-key`** (not `platform-fallback`). That line is the proof it
      picked up their key. `platform-fallback` here means the field is blank or didn't save - re-paste.
- [ ] Or the client's own proof: they draft something (a reply in chat, or a thanks note via the
      extension) and it comes back normally - no "your Anthropic key was rejected" message.

**Watch out - the brief is ON from provisioning, before any key exists. CORRECTED 2026-09-06.**
This warning used to say the overnight brief would quietly fall back to Guy’s platform key and he
would silently pay for their nightly run. **That is no longer what happens.** `config/anthropicClient.js`
resolves three lanes in order: a stored client key (`client-stored-key`), then the platform key for
the owner and managed-plan clients only (`platform-fallback`), then `none-blocked`. A BYO client with
a blank Anthropic API Key lands in `none-blocked` - the brief does not run at all and is never billed
to Guy.

So the risk flipped: it is no longer Guy’s money, it is the client’s brief silently doing nothing
between joining and this step. Not urgent, but do not promise a client their overnight brief before
their key is on the row.
The fix is just sequence: key in the field first, brief switched on second. (A managed-plan client is
the deliberate exception - they're *meant* to run on your key.)

**Watch out - the two-keys confusion.** Clients (and you, at 5pm) mix up the claude.ai *subscription*
that powers the chat with the Claude *API key* this step is about. They are separate accounts with
separate billing. If someone says "but I already pay for Claude" - yes, and that covers the chat;
this key covers the server-side drafting, and it's usually only a few dollars a month at their cap.

**Watch out - a revoked or capped key later on.** This is the safety net working, not a bug. If a
client revokes their key or hits their spend cap, their drafting stops with a clear "your Anthropic
key was rejected - update it" message, and the overnight brief emails you a "key rejected" alert and
serves yesterday's brief (flagged stale). It never silently moves onto your key. The fix is always
the same: they make a fresh key (or raise the cap) and you paste it into the field.

---

## STEP 12 EXPANDED - demonstrate /wg on LinkedIn [live]

The payoff beat. Their key is in (step 11), their instructions are set (step 6), the panel loads
(step 10) - so now it drafts in their voice on a real profile, with them watching.

**Say to the client:** "Right - this is the bit I've been wanting to show you. Find someone real on
LinkedIn, someone you'd genuinely reach out to. Type /wg on their profile and watch what it writes.
That's your voice, from the interview you did, on a person it just read."

**THE CLIENT DOES:**

1. Opens a **real** profile they'd actually message - not a made-up test.
2. Types **/wg** and reads what comes back.
3. Edits it. **Their edit is the lesson** - it shows them the thing is a starting point rather than
   an oracle, and it teaches Wingguy at the same time.

**YOU DO:**

- [ ] Point out that the draft came from THEIR instructions - link it back to the homework they did
      at step 6, so the twenty minutes they spent pays off visibly.
- [ ] Show them "update my rules" as the door for anything that sounds off.

**Check it worked:** they read the draft and say some version of *"that actually sounds like me"*.
That sentence is the whole point of the journey up to here. If a "your Anthropic key was rejected"
message appears instead, the key didn't save - back to step 11.

---

## STEP 13 EXPANDED - the rest of what it can do [live]

Now that the core works, show the things they'd never find on their own. **Pick two or three that
fit this client** - don't tour the whole cabinet.

**The one to lead with - people you've met.** A lead who came out of a recorded conversation can be
added **without a LinkedIn URL**. That matters because the people a client meets on calls are often
not the people Linked Helper collected, and until this shipped (2026-09-04) those people fell down a
crack.

- Transcripts attach **by identity, not by exact email string**. A recorder that mangles an address
  no longer silently loses the meeting - which is exactly how a client concluded the system was
  broken.
- If Wingguy is holding a **parked meeting** for someone, it says so and offers the door. It never
  stays quiet about a miss.
- The New Leads page offers **possible matches** to merge - same person, combine; different people,
  dismiss. Never an automatic merge on name alone.

**Watch out - a lead with no URL stays out of the scoring queue.** A skeleton record holds their
meetings and their emails, but it isn't scored until a URL or an About section arrives, because
there's nothing to score yet. When Linked Helper later collects that same person, a same-email
skeleton is adopted automatically and joins the queue. Set the expectation on the call: "this person
is in and their history is attached - they'll get scored once we have their profile."

**Others worth showing, if they fit:**

- **"Prep me for my meetings"** - the dossier before a call, pulling last time's transcript.
- **The follow-up queue** - recommendation-first, so it tells them what to do rather than handing
  them a list.
- **"What's my history with this person?"** - the mail and meeting record in one answer.
- **Their portal** - the setup page, their instructions, and the review screen.

**Always say this one, whatever else you pick - the edits nag (added 20 Nov 2026).** Every time they
change a Wingguy draft before sending it, Wingguy keeps both versions. After a few weeks of sends,
Wingguy starts telling them they have "unreviewed edits". Most people ignore it or think they have
to go through them one by one. They don't. Set it up now, so the first nag doesn't come as a surprise.
Say:

"Once you've had a few weeks of sends, Wingguy will nag you about unreviewed edits. That's every
time you changed one of its drafts before you sent it - it keeps what it wrote next to what you
actually sent. Don't ignore it, and don't do it by hand. Just type 'review my edits - have a stab at
the patterns and save them', and Claude will go through the lot, pick up the habits, and turn your
changes into instructions. You can always change or undo them. I did my first hundred sitting by a
pool."

---

## STEP 14 EXPANDED - Linked Helper, last on purpose, and where it should run [live]

> **⚠ GUY - BEFORE EVERY MACHINE CALL: THE WEB LINK (29 Sep 2026 - replaces the desktop icon)**
>
> The client gets into their Linked Helper machine by a **link in their web browser**:
> `https://<client-id>.mywingguy.com` -> their email -> a six-digit code -> the machine's screen.
> Nothing installed, no Tailscale on their side. Your own way in (Tailscale + Remote Desktop) is
> unchanged.
>
> - **Is the link built?** Their row has a `Machine Link`. If not:
>   `node scripts/machine-browser-link.js <Client-ID> --install` (it is a second command after the
>   build, not part of it).
> - **Will their code arrive?** The code goes to the address on their row. If they will type a
>   different one, or their work inbox blocks it, add it first: `--add=their@address`.
> - **They do not need you to sign in.** Send them knowaguy.com.au/open-your-machine - they sign
>   in to Linked Helper and LinkedIn alone, and the machine builds the campaign by itself.
>   `Machine Status` on their row ends `setup waiting` / `setup done` / `setup STOPPED - why`.
> - **What the call IS for:** going through the campaign together before it starts (below).
> - **The proof:** `Machine Icon Proven` = the day the CLIENT opened the link themselves. Same
>   field as before. As at 30 Sep 2026 no client has done it yet - watch the first ones.

This is the closing move of onboarding for new clients (decided 2026-08-22), and it deliberately
comes after everything else. The early sessions build trust through the Wingguy plumbing; by the
time you get here the client understands why the collection engine matters and wants it right.

**Say to the client:** "Now that you've seen what Wingguy does with the people in your database,
let's fill it. This is the step that decides who you'll be meeting, so it's worth the thought
you've already been giving it - and remember, it's changeable, so we aim roughly right and adjust."

**You do:**

- [ ] Confirm the targeting is decided BEFORE this session - it should have been threading through
      every session since session 1. If it hasn't, send the prep question ahead of time: ask
      Wingguy *"talk me through who I should be looking for and how to build my search"* (it
      serves the Wingguy Learning topics: who you're looking for / finding your audience / your
      LinkedIn profile).
- [ ] Confirm their profile says connector (headline + About, connector first) - the first thing
      every new connection does is look them up.
- [ ] Then the campaign, together. It is already built on their machine - ONE connect campaign,
      a template based on yours, with your note and your name on it. Go through it with them:
      the note rewritten in their words, how many go out and the rest between batches, which days
      and hours, and their search URL in. Only then start it. The trial clock only starts at first
      campaign launch, so all the prep above is free. Their page: knowaguy.com.au/your-campaign.
- [ ] **Set "Email Series Start Date" on their Clients row** (Master Clients base) - convention is
      this session's date. The client email drip starts from that date and takes over the weekly
      drumbeat when the onboarding sessions stop, covering the collection quiet zone. Blank = the
      series never starts for them. (Until the drip send loop is built, the date is recorded but
      nothing sends - set it anyway so launch day is on the record.)
- [ ] **Their web link, proven by them** - they open it on their own computer and see their
      Linked Helper screen. Then set `Machine Icon Proven`. Steps: "The client's web link" below.

**Check it worked:** first profiles land in their leads base and get scored overnight.

**Watch out:**

- The 14-day trial starts at first campaign LAUNCH - never launch a test campaign "just to see"
  during an earlier session, or the clock burns while the rest of onboarding finishes (this is
  what stalled a real client's collection in Aug 2026).
- One LinkedIn account, one machine - never run Linked Helper from two computers at once.
- When the trial ends: yearly + pro, and Guy has a 10% promo code - send it before the trial runs
  out.

---

### The VPS conversation - an overview, not a push (belongs here, 2026-09-06)

**SUPERSEDED 10 Sep 2026 - read the smooth path below instead.** The machine is now standard for
every client and is bought BEFORE this session: concierge clients buy it in step 5 of the run
sheet with Guy driving, self-serve clients from the ten-minute email below, guided by their own
Claude. It is not offered, it is how Linked Helper is run. This section is kept for the one case
it still fits - a client who already runs Linked Helper on their own machine and would rather not
move. For them, and only them: offer, explain, and take no for an answer.

Linked Helper runs on a computer, not in the cloud, and on the client's own machine it **dies
quietly**. The laptop sleeps, Windows restarts, and nothing reopens by itself - the Launcher does not
auto-start, and opening the Launcher does not reopen the instance either. Nobody notices for weeks:
one client's ran dead for roughly ten weeks, another's trial lapsed while it sat idle.

**What to say:** "Linked Helper is a program that has to actually be running for anything to happen.
On your laptop that means it stops every time the machine sleeps or restarts, and you'd have no way
of knowing. A small always-on machine - a VPS - doesn't sleep and doesn't get shut for the school
run. It's also one I can see, so if it stalls it's something I fix rather than something you
discover."

**Why it is a move, not an addition:** one LinkedIn account runs on one machine. If collection moves
to the VPS, it stops running on their laptop - that is the point, but say it out loud so nobody is
surprised.

**Offer it, explain it, and take no for an answer.** Clients have declined and stayed perfectly
happy. Note the decision on their record and **do not re-pitch a client who has said no.**

Machine setup detail, if it goes ahead: `docs/linked-helper-machine-setup.md` on main. Recovery does
not depend on anyone clicking anything - the Launcher's "open and run campaigns" is a command we can
issue.

### The smooth path - decided 10 Sep 2026, made self-serve 29-30 Sep 2026

Nothing in a machine build needs the client on a call any more. The one sitting that remains is
the campaign. The shape from here:

| Who | What | How long |
|---|---|---|
| Client, by email | Buys the machine, guided by their own Claude via the playbook topic "Your Linked Helper machine" (pictures: knowaguy.com.au/your-machine). Supplier order since 1 Dec 2026: OVH Sydney VPS-2 first, Binary Lane second, Vultr third - the first with stock in Australia that day. Binary Lane: they paste the key and send the IP. OVH: they text that it is bought, and the last step to let you in is done together (not yet proven on a client account - the first one is the test). Anything secret comes by text or Zoom chat, never email. | ~10 min, no call |
| You, solo | `setup-ubuntu-vps.sh` with `TS_AUTHKEY=$(node scripts/tailscale-auth-key.js <Client-ID>)` so it joins Tailscale by itself (no login link to click), watchdog, backup. Then `node scripts/machine-browser-link.js <Client-ID> --install` for their web link. Runs end to end without stopping - anything still owed is listed at the end. | ~25 min, no client |
| Client, alone | Opens their link, signs in to Linked Helper and to LinkedIn (LinkedIn texts them a code). Page: knowaguy.com.au/open-your-machine. | ~10 min, no call |
| The machine, alone | Within a few minutes of the sign-in it brings across any waiting history and builds the ONE connect campaign. Their row's `Machine Status` says `setup done`. | ~10 min, nobody |
| Both, one sitting | **The campaign, together, before it starts** - the note, the batch size, the days, the search. It is a template carrying your note and your name until you do. | ~30 min |

Buying the machine stays with the client - it is what makes it theirs. Don't take that on too.

⚠ As at 30 Sep 2026 the self-serve sign-in and the machine finishing itself are built and installed
but NOT yet proven by a real client run - Roland Illyes is first. Until one has gone through, be
reachable when a client says they are about to sign in.

### The client's web link (decided 29 Sep 2026)

Every client ends up needing to open their own machine - to top up a campaign, or just to see it
running. They do it through a link in their browser. How it is made, and what can go wrong, is in
`docs/linked-helper-machine-setup.md`, "The client's web link".

- [ ] **Build it:** `node scripts/machine-browser-link.js <Client-ID> --install` from the laptop,
      Tailscale on. It writes `Machine Link` on their row and prints how many of Cloudflare's 50
      free people are used.
- [ ] **Check the address they will type is allowed.** `--plan` prints the list. It is their
      `Client Email Address` plus anything in `Machine Link Emails`. If your emails reach them at a
      different address, or their work inbox is strict, `--add=` it BEFORE you tell them.
      Never hold the build for an address you don't have yet - build the link with what is on the
      row, and `--add=` the other one when it arrives (it does not touch the machine).
- [ ] **Check their row** reads `web link ok` at the end of `Machine Status`. No such words on a
      machine with a link = it has an old watchdog; copy the current `lh-watchdog.py` on.
- [ ] **Tell them** - the link, knowaguy.com.au/open-your-machine, and knowaguy.com.au/your-campaign.
      They can also type "open my Linked Helper machine" in their Claude, or use the button on
      their My Wingguy page.
- [ ] **Prove it:** they open it on their own computer. Then `Machine Icon Proven` = that date.
      You opening it proves the plumbing, not that they can get in.

**Mac and iPad:** it is a web page, so it works on both. iPad shows the screen but our page has no
on-screen keyboard yet.

**Only one person on the screen at a time.** If you are both connected you see the same screen and
fight over the mouse - say so, so nobody is surprised.

### SUPERSEDED 29 Sep 2026 - the client's desktop icon (26-29 Sep 2026)

Replaced by the web link above after it failed on two calls running (a Tailscale signup that
landed on a paid trial; a laptop added as the wrong kind of device). Kept only because Julian
Davis has no link yet as at 30 Sep 2026. Do not set this up for anyone new.

- [ ] **Ask which account they'll use** - one they own personally and will keep: Gmail, or a
      personal Microsoft account. Not a work address, and never yours. Their own account is what
      keeps the machine theirs if they leave.
- [ ] **Send the share link - link first, no install first (Guy 26 Sep 2026).** Tailscale admin
      (login.tailscale.com) -> Machines -> the `...` on `lh-<client>` -> Share -> **Copy share
      link**, paste it in the Zoom chat. One click walks them through it: sign in with that account
      (which creates their Tailscale account), accept the machine, then download the app. They see
      that machine and nothing else of yours; its row then shows "Shared out +1".
- [ ] **They install the app and sign in with the SAME account.** Accept as one account and sign
      the app in as another, and the machine never appears and the icon never connects. Wrong
      account? Remove it in the same Share box and send a fresh link.
- [ ] **The icon should already be on their desktop** - the updater put it there (see the box at
      the top of this step). If not: paste their install line on their laptop (upgrades the
      updater, icon within a minute), or as a last resort `node scripts/make-client-rdp.js
      <Client-ID>` (add `--size=2560x1440` if their machine's screen was changed to match their
      monitor) and drag the file into the Zoom chat. Never email it - Outlook blocks .rdp.
- [ ] **Prove it:** you close your Remote Desktop window, they double-click the icon and see the
      Linked Helper screen - no password prompt, the machine has it built in.
- [ ] **Check `Machine Icon Proven`** on their Clients row - the updater fills it in the first time
      their laptop reaches the machine (within the hour; paste the install line again to make it
      run now). Set it by hand only if they are not on the updater. The preflight flags any built
      machine with it blank.

**Mac:** the same file opens in Microsoft's free Windows App (Mac App Store). Never proven.

### The pre-session email (template, Guy's voice) - CURRENT

> **Subject:** Your Linked Helper machine - about ten minutes of your time
>
> Hi <Name>,
>
> Next step is the machine Linked Helper runs on.
>
> Linked Helper is a program that has to be running for anything to happen. On your laptop it stops
> every time the machine sleeps or restarts, and you'd have no way of knowing. You're busy, and you
> want this to be as close to set and forget as it can be. Otherwise you find out five days later
> that it stopped, nothing has been coming in, and now you're the one who has to keep an eye on it.
> That's a complete pain, and it's exactly what we're avoiding.
>
> So instead it goes on a small computer in a Sydney data centre that never sleeps. It doesn't get
> shut for the school run, and it's one I can see - if it ever stalls, it's something I fix rather
> than something you discover.
>
> On cost: it's about A$20 a month, on your own account and your own card, so it's yours - if you
> ever walk away, you cancel it and nothing of yours is tangled up in mine. Put it next to what the
> whole Wingguy setup replaces and it's small change. Having an assistant do what this does would
> run to several thousand dollars a year, and doing it yourself costs the one thing you don't have.
> It's worth the ten minutes to set up and it's worth the twenty dollars a month.
>
> Your part, and you don't need me for it: open a chat in Claude (the same Claude you've wired
> Wingguy into, so it knows all about this system) and say
>
> Help me set up my Linked Helper machine
>
> It walks you through the purchase one screen at a time and tells you exactly what to send me at
> the end.
>
> One rule: anything with a password in it comes to me by text or Zoom chat, not email. Email
> systems mangle these things, and I'd rather not find that out on our call.
>
> Once I have what you send, I build the machine on my own - desktop, Linked Helper, the
> self-restart, the nightly backup, and the monitoring that tells me if it ever stops. Then I send
> you a link that opens it in your web browser, and you sign in to LinkedIn on it in your own
> time. That's the only bit that needs you, because LinkedIn texts you a code the first time it
> sees a new machine.
>
> Cheers
> Guy


---

## STEP 15 EXPANDED - Reconnect: they connect their LinkedIn [live, session one]

**Say to the client:** "Before we set anything else up, we start with the people you already know.
Over the years you've had hundreds of conversations on LinkedIn that just stopped. This finds the
ones worth picking up and gives you twenty a day. All I need from you today is one click."

**You do:** share your screen on the journey page (their portal's Start Here, or "Your Wingguy
Journey") and talk through stop 2. Then paste the link into the meeting chat.

**The client does:** clicks the link, signs in to LinkedIn on the page it opens, approves.

**Claude does:** mints the link when you ask ("get me the LinkedIn link for <client>" - or the
Reconnect panel on My Clients: choose the client, Get link). It lasts 24 hours. When they approve,
their record gets its LinkedIn account id and the date by itself.

**Check it worked:** ask Claude "has <client>'s LinkedIn connected?" - `Unipile LinkedIn Account ID`
is on their record. Their mail and calendar connection is untouched; this is a separate one.

**Watch out:**
- Do it ON the call. The clock on their history starts at the click - a link sent "for later" is a
  session two with nothing to read.
- It only READS. If they ask: it never posts, connects, messages or changes anything. Sales
  Navigator's inbox is not used - Wingguy works from the ordinary one.
- The connection is for one month (it switches itself off, with a warning email to you five days
  before). Their list keeps working after that.
- When their first batch lands, YOU get "ready for a session" and THEY get an email (you copied,
  replies come to you) with the step 16 steps to do it themselves - only once their Claude key
  is on their record. No key yet? The email waits, and goes the first morning after the key is in
  (since 11 Dec 2026). Your email says whether it went. A client who would rather do it live replies to book.
- No client has clicked one of these links yet as at 6 Oct 2026 - watch the first one land.

## STEP 16 EXPANDED - Reconnect: their description, the samples, two yeses [live, session two]

**Say to the client:** "Your conversations are in. Now you tell Wingguy, in your own words, who you
want to hear from again - and it shows you thirty of your own conversations scored, so you can say
where it's got it wrong."

**You do:** nothing but steer. Have them share THEIR screen and their own Claude.

**The client does:** says **"set up my reconnect list"** in their Claude. Answers the questions,
reads the draft description, looks at the thirty samples and says which are wrong. Then says yes
twice: once to read all their conversations (the cost is shown first - a few dollars on their own
key), once to choose how many people to bring in.

**Claude does:** everything else - the sample, saving the description, the full read (it runs for
some minutes; use them to show the Follow-Ups screen), the counts at cut-off 3 and at cut-off 4,
bringing the people in and switching the list on.

**Check it worked:** their Follow-Ups screen shows a Reconnect section with twenty people. Open one
together and do the first /wg (that is step 12).

**Watch out:**
- Needs first: their Claude key (step 11), their instructions (step 6), the extension (steps 9-10),
  and their history started (step 15). "Their history has not arrived yet" from the tool means
  step 15 did not take.
- Do not rush the samples. The description decides the quality of their list for months; a vague
  one gives a poor list.
- The cut-off: with big numbers, 4 is plenty. It can be lowered later.
- Older conversations keep arriving for a week or so and are read and added by themselves.
- Disconnects are NOT part of this. That is an optional extra for a client near LinkedIn's 30,000
  limit - its own switch (`Reconnect Disconnects`), off by default. The Reconnect panel on My
  Clients flags who is near the limit.

## THE EXTENSION UPDATE FOLDER - delivery that survives updates

**★ THE MODEL (updated 2026-08-25 - ONE SYNCED LANE + ZIP; supersedes the 2026-08-21
three-lane doctrine and everything before it about work accounts or client-owned folders):**

The extension installs once, but it gets improved - and updates must reach the client's computer
with ZERO ongoing effort from them. The mechanism: one **Wingguy folder** per client, **owned by
Guy in HIS cloud storage and shared to the client VIEW-ONLY**; the client's own sync tool pulls
it down; the browser picks up a new version at the next restart (or the refresh button for
immediately). Guy's ship command (`scripts/ship-extension.js`) pushes every new version into
every folder with Guy's own credentials - no client ever approves an app, and no employer is
ever involved. The client record carries **Extension Folder Provider** + **Extension Folder Ref**.

The lanes on offer to clients:

1. **Personal OneDrive - THE DEFAULT for every synced client, Windows or Mac.** The client
   syncs Guy's shared folder with the OneDrive app. The Julian model, syncing in the field
   since 2026-08-13; push automated (local copy on Guy's machine) 2026-08-21. Why it's the
   default: a OneDrive folder is a REAL local path that exists from boot, so with the
   "Always keep on this device" pin the extension folder is always readable, no matter what
   starts first. Nearly every Windows user already has what's needed: the OneDrive app ships
   preinstalled, and Windows 11 setup already made them a personal Microsoft account (it's
   what they sign into Windows with) with 5GB free - overkill for a few megabytes. Macs
   install OneDrive from the App Store (Julian proves it works).
2. **Zip self-manage** - ONLY for tech clients who prefer to manage their own copy (Ashley),
   and the fallback for company-managed machines that block personal accounts. Built with
   `git archive "origin/main:wingguy-extension" --prefix=Wingguy/ --format=zip`; delivered by
   Zoom chat where a mail filter (Proofpoint) mangles emailed links.

**Personal Google Drive is PARKED as a client lane (decided 2026-08-25). Do not offer it.**
The API push works (proven 0.3.12, 2026-08-20) and the code stays in ship-extension.js,
dormant. Why parked: Google Drive for desktop's streaming mode mounts a virtual drive
(`G:`) only after the Drive app starts - and Chrome SILENTLY REMOVES a developer-mode
extension whose folder it can't read at browser start. So any reboot where the browser wins
the startup race makes the extension vanish (hit Guy twice; diagnosed 2026-08-25; the
offline pin does NOT help - the drive letter itself is missing, not the files). Google
offers no per-folder real-local sync: "Mirror files" is all of My Drive or nothing, and is
unverified for shared folders. The only honest client experience on this lane is "sometimes
it disappears after a restart, here's the 30-second re-load" - not good enough as a default.
Revisit only for a genuinely Microsoft-refusing client, eyes open, or fold it into the
Chrome Web Store endgame (~20+ extension clients).

**Microsoft 365 WORK accounts are NOT a delivery channel - rejected 2026-08-21.** Two reasons,
both proven the hard way: (a) a share from outside can never sync into an M365 work account, and
Guy can never push into one from outside the company's tenant (hard Microsoft limits - Ashley,
2026-08-20); (b) every workaround needs the client's company to approve something, which is the
same wall that stalls calendar admin consent for weeks. Instead: a work-Microsoft client on
their OWN machine (Rick) simply uses a free personal Microsoft account - work and personal
OneDrive run side by side on one PC without conflict. A client on a company-managed machine that
blocks personal accounts goes on the zip lane, or gets updates done together on calls. **Do NOT
resurrect the work-tenant lane without Guy explicitly reopening it.**

**View-only is load-bearing:** the folder's contents execute inside the client's browser, so
only Guy's account may ever be able to write to it. Never grant edit rights.

**The ask changes too (re-simplified 2026-08-25):** two questions - **"is the computer you use
for LinkedIn your own, or one your company manages?"** and **"do you have a personal Microsoft
account?"** (for Windows users the answer is nearly always "yes - it's what I sign into Windows
with", even if they live entirely in Google, like Guy did). Own machine + personal Microsoft
account = OneDrive lane, no IT department in the loop. Company-managed machine = zip lane or
updates together on calls; don't fight the policy - and it's worth gently making the point that
their network is a PERSONAL asset that belongs on a machine they own.

### EDGE WORKS - proven on a real machine 2026-08-21 (Guy's own, Edge 151, extension v0.3.12)

The extension is a Chrome extension in name only. It ran in Edge unchanged, first go, `/wg` live on
a LinkedIn profile with no reload needed. A read of the source beforehand found nothing
Chrome-only: every browser API it uses (storage, tabs, scripting, messaging, the toolbar action) is
standard MV3 that Edge supports, the manifest carries no `minimum_chrome_version`, no `key` and no
`update_url`, and the code does not sniff which browser it is running in. So **stop calling it
"Chrome only" to clients** - if they live in Edge, put it in Edge.

**What differs from the Chrome install:**

- `edge://extensions/`, not `chrome://extensions/`.
- **Developer mode is a toggle in the LEFT sidebar in Edge**, not the top-right corner.
- One content script needs Edge 111+ (`world: "MAIN"`). Anything from the last couple of years is
  fine; `edge://settings/help` shows the version if in doubt.

**⚠ THE TRAP - the extension's storage is PER BROWSER.** A fresh install in Edge inherits nothing
from the same person's Chrome copy. **They must open their portal once in Edge** before `/wg` will
know who they are. Skip it and a perfectly good install looks broken. Same applies in reverse, and
to anyone running both browsers side by side.

**The only friction Guy hit was signing in to LinkedIn (and the portal) from scratch, 2FA
included - nothing to do with the extension.** That is a cost of using a browser you don't
normally use, so budget five minutes for a client being moved to a new browser, and none at all
for a client who already lives there. Rick Wong is an Edge native, so he should hit less of this
than Guy did.

The update folder mechanism is unaffected - Edge picks up a new version on browser restart exactly
as Chrome does.

**The comms doctrine (bulletproof rules, learned 2026-08-20):**
- Two steps: ASK first (which cloud + Windows or Mac), then send exactly ONE card that matches
  their answer. Nobody ever reads steps that don't apply to them.
- Cards are FROZEN canonical text - proven click-for-click on a real machine before first client
  use, carrying a proven-on note. A client stalling on a step = fix the card the same day.
- Every step says WHERE it happens (File Explorer, never the browser) and ends with
  "you'll know it worked when...".
- Every risky step has a zero-cost exit: "stop here and reply - we'll do it together on the
  call, two minutes, nothing lost." Nobody troubleshoots alone.
- The loop closes BEFORE the call: client replies "done", Guy ships to their folder and the
  client confirms the files appeared. No session ever starts with a delivery surprise.

### The ask email (send at the extension stage, before the install session)

> Subject: Your Wingguy extension - one quick question first
>
> Hi [name],
>
> Next up is the extension - the piece that puts Wingguy right inside LinkedIn, the /wg
> magic I showed you.
>
> Before I send it over, one thing to get right: I don't just install it once - I keep improving
> it, and I want my updates to reach your computer automatically, without you ever having to
> download anything. That works through a folder I set up and share to you in a personal cloud
> account.
>
> So, three quick questions:
>
> 1. Is the computer you use for LinkedIn your own, or one your company manages?
> 2. Do you have a personal Microsoft account? If you're on Windows, it's almost certainly the
>    account you sign into Windows with (a hotmail, outlook.com or live.com address). Tell me
>    the address. Work accounts don't work for this one, so if you're not sure what you've
>    got, just say so and we'll sort it together on the call. Nothing lost.
> 3. Is your computer Windows or a Mac?
>
> Reply with those and I'll set the folder up at my end and send you the two steps to connect
> it - about two minutes, once, and then updates look after themselves forever.

### The folder standard (new clients from 2026-08-21)

One folder per client, named **Wingguy**, with the extension files (manifest.json) DIRECTLY
inside it - the client loads that one folder and never sees the plumbing. Guy's side of the
layout:

- onedrive: `OneDrive / Wingguy-clients / <Client-ID> / Wingguy` - share the inner **Wingguy**
  from onedrive.live.com; **Extension Folder Ref** = the path
  `Wingguy-clients/<Client-ID>/Wingguy`. Guy himself is on this standard path
  (`Wingguy-clients/Guy-Wilson/Wingguy`, no share needed - it's his own OneDrive) since
  2026-08-25, when he moved off the parked gdrive lane; his old
  `My Drive/Wingguy/wingguy-extension` folder is retired.
- (parked gdrive lane, for the record: `My Drive / Wingguy-clients / <Client-ID> / Wingguy`,
  ref = the folder's ID from its drive.google.com URL.)
- Exception that pre-dates the standard, leave it alone: Julian's INNER LAYOUT - his folder
  was MOVED to the standard path 2026-08-21 (web move on onedrive.live.com; share to both his
  addresses survived, verified in Manage Access; renaming was avoided on purpose - a rename
  would have changed the folder's name on his Mac and killed his loaded extension). His ref =
  `Wingguy-clients/Julian-Davis/Wingguy/wingguy-extension` - files sit one level deeper than
  the standard because his Mac loads that inner folder. Ship re-proven at the new path
  (0.3.12, byte-identical).

⚠ Loading from a NEW folder path gives the extension a NEW identity in the browser - storage
starts blank, so the client (or Guy) must open the portal once to sign back in. Budget that
into any folder move.

### How a ship runs (the two-environment split)

`node scripts/ship-extension.js` covers every configured client and prints a per-client table.
Each lane runs where its access lives, and the script SKIPS (never silently drops) what it
can't reach from where it's running:

- **onedrive clients** - run it **locally on Guy's machine**: it copies the files into Guy's
  synced OneDrive folder and the OneDrive app carries them up. No Azure, no tokens, ever. A
  Render run lists them as SKIPPED. (Local runs need `.env` with AIRTABLE_API_KEY +
  MASTER_CLIENTS_BASE_ID - already set up on Guy's machine, values copied from the prod env.)
- **zip clients** - no script: build the zip (below) and hand it over.
- **gdrive clients** - none exist (lane parked 2026-08-25); if ever revived, run as a
  **Render one-off job** (the `GOOGLE_SHIP_*` env lives on prod). A local run lists them as
  SKIPPED.

So a full ship = one local run (onedrive) + zips for zip-lane clients. Proven 2026-08-21: local
run shipped Julian-Davis 0.3.12, verified byte-identical to origin/main; Julian's by-hand era
is over. 2026-08-25: same local run shipped Guy-Wilson onto the standard OneDrive path.

---

## THE ONEDRIVE LANE - the default for every synced client

**What Guy does:**

- [ ] After the ask email reply: create `OneDrive/Wingguy-clients/<Client-ID>/Wingguy` (in
      File Explorer on Guy's machine is fine - it's Guy's own OneDrive).
- [ ] Share the **Wingguy** folder to the client's personal Microsoft address from
      **onedrive.live.com** with **"Can view"** (Windows' right-click "Give access to" is LAN
      sharing, NOT OneDrive - always share from the website). Never edit rights.
- [ ] Set their row: **Extension Folder Provider** = `onedrive`, **Extension Folder Ref** =
      `Wingguy-clients/<Client-ID>/Wingguy`.
- [ ] First ship to just them: `node scripts/ship-extension.js --client=<Client-ID>` **run
      locally on Guy's machine** - table must say OK at the current version. Give OneDrive a
      minute to sync up before the client looks.
- [ ] Send the card below.
- ⚠ For a client whose company mail mangles links (Proofpoint - Rick): send the share link by
      Zoom chat or text, never email.

**What the client does [DRAFT - UNPROVEN in this direction; walk it on a real machine
(Rick, 27 Aug, is the proving run), stamp the proven-on date, then freeze]:**

> Great - OneDrive it is. I've already set the folder up and shared it to your personal
> account, so your part is two small steps, once, and then my updates reach you automatically
> forever.
>
> 1. **Add my folder to your OneDrive.** Open the share message I sent you and click the link -
>    it opens the OneDrive website. Sign in with your **personal** Microsoft account (the
>    hotmail/outlook one you gave me, not your work sign-in). You'll see the **Wingguy**
>    folder - click **Add shortcut to My files** in the menu bar at the top.
>    *You'll know it worked when: back on your computer, the Wingguy folder appears in File
>    Explorer (the yellow folder icon in your taskbar) under **OneDrive** in the left-hand
>    column.*
>    *If anything looks different from what I've described, stop here and reply with what you
>    see - we'll do it together on the call, two minutes, nothing lost.*
> 2. **Pin it to your computer.** In File Explorer, right-click that **Wingguy** folder and
>    choose **Always keep on this device**.
>    *You'll know it worked when: the icon next to the folder becomes a solid green circle
>    with a white tick.*
>
> Then just reply "done" and I'll confirm the files are flowing - so before our call we both
> already know it's working.

---

## THE ZIP LANE - tech self-managers (their choice) + company-locked machines

**What Guy does:**

- [ ] Build the zip fresh from main every time - NEVER from a checkout:
      `git archive "origin/main:wingguy-extension" --prefix=Wingguy/ --format=zip -o wingguy.zip`
- [ ] Hand it over: attach to email, or by **Zoom chat/text for Proofpoint-afflicted clients**
      (Ashley: email is fine).
- [ ] On every later ship: send the new zip with a one-liner - "new version [X.Y.Z], same
      routine".
- [ ] Their row: **Extension Folder Provider / Ref stay BLANK** (nothing to push to) - which
      means the preflight can't tick "extension updates" for them; that's correct, the send is
      manual.

**What the client does [DRAFT - confirm the wording with the first zip-lane client, then
freeze]:**

> You're on manual updates - you asked to run your own copy, so here's the routine. It's the
> same every time, about a minute.
>
> **Once, at the start:** make a permanent home for it - a folder like **Documents\Wingguy**.
> NOT your Downloads folder (things in Downloads get cleaned up, and the extension dies with
> them).
>
> **Every time I send a new version:**
>
> 1. Save the zip I sent you, right-click it, choose **Extract All...**, and point it at your
>    Wingguy home folder, replacing what's there.
>    *You'll know it worked when: the folder's files show today's date.*
> 2. Go to your browser's extensions page (**chrome://extensions** or **edge://extensions** in
>    the address bar) and click the **↻ reload** arrow on the Wingguy card, then refresh any
>    LinkedIn tabs you have open.
>    *You'll know it worked when: the version number on the Wingguy card matches the one I
>    sent you.*

---

## PARKED 2026-08-25 - THE GOOGLE DRIVE LANE (do not offer; kept for the record)

Why it is parked is in THE MODEL section above (Chrome silently removes the extension when
the streamed G: drive loses the startup race). The push code stays dormant in
ship-extension.js. Everything below is the lane as it stood - do NOT send these cards.

**What Guy does:**

- [ ] After the ask email reply: create `My Drive/Wingguy-clients/<Client-ID>/Wingguy`, share
      the **Wingguy** folder to the client's gmail as **Viewer** (never Editor - edit rights =
      code injection into their browser).
- [ ] Set their row: **Extension Folder Provider** = `gdrive`, **Extension Folder Ref** = the
      folder ID from its drive.google.com URL.
- [ ] First ship to just them: `node scripts/ship-extension.js --client=<Client-ID>` as a
      Render one-off job - table must say OK at the current version.
- [ ] Send the card below. When they reply "done", they install (see the install card) on the
      call or solo.

**What the client does [DRAFT - UNPROVEN in this direction; walk it on a real machine, stamp
the proven-on date, then freeze]:**

> Great - Google Drive it is. I've already set the folder up and shared it to you, so your part
> is two small steps, once, and then my updates reach you automatically forever.
>
> **First, a quick check:** open File Explorer (the yellow folder icon in your taskbar) and
> look at the left-hand column for **Google Drive**. If it's there, carry on. If it's not,
> stop here and just reply "not there" - it means Google's desktop program isn't installed
> yet, and we'll set it up together on our call. Two minutes, nothing lost.
>
> 1. **Put my folder into your Drive.** In your web browser, go to **drive.google.com** (signed
>    in with the same Google account you gave me). Click **Shared with me** in the left-hand
>    column - you'll see a folder called **Wingguy** shared by me. Right-click it, choose
>    **Organise**, then **Add shortcut**, pick **My Drive**, and click **Add**.
>    *You'll know it worked when: Wingguy appears when you click My Drive.*
> 2. **Pin it to your computer.** Back in File Explorer: click **Google Drive** in the
>    left-hand column, open **My Drive**, right-click the **Wingguy** folder, go to **Offline
>    access**, and choose **Available offline**.
>    *You'll know it worked when: a green tick appears next to the folder.*
>
> Then just reply "done" and I'll confirm the files are flowing - so before our call we both
> already know it's working.

### On-call script - installing Google Drive for desktop (when the client replied "not there")

Read this out, watching their shared screen:

1. "Open a new browser tab and go to **google.com/drive/download**. Click the download button
   for Drive for desktop, and run the file it gives you."
2. "It'll ask you to sign in. **Before you click - which Google account is it showing?**" (The
   wrong-account trap applies here exactly like calendars: it must be the personal account Guy
   shared the folder to. If the wrong account shows, sign in with the right one.)
3. "Accept the defaults and let it finish. You'll know it's done when **Google Drive** appears
   in the left-hand column of File Explorer."
4. Then run the card above from step 1, together.

---

## THE INSTALL CARD - loading the extension into Chrome or Edge (one-time, any lane)

**What Guy does:** send this after the client's update folder is flowing (OneDrive lane) or
with the first zip (zip lane). Do it together on the call for anyone non-technical - it's the fiddliest
single step in the journey. ⚠ Rick (27 Aug) = Edge, first client walk-through of this card.

**What the client does [DRAFT - Chrome side matches what Guy has done on his own machine many
times; the Edge wording was proven on Guy's machine 2026-08-21; freeze after the first client
walk-through]:**

> One-time setup - after this, updates arrive on their own and at most I'll ask you to click
> one refresh button.
>
> 1. **Open your browser's extensions page.** Click in the address bar and type
>    **chrome://extensions** (Chrome) or **edge://extensions** (Edge), then press Enter.
> 2. **Turn on Developer mode.** In Chrome it's a toggle in the TOP-RIGHT corner; in Edge it's
>    in the LEFT sidebar. Click it so it's on.
>    *You'll know it worked when: a "Load unpacked" button appears.*
> 3. **Load the folder.** Click **Load unpacked** and pick your **Wingguy** folder (under
>    Google Drive or OneDrive in the picker's left-hand column - or your Documents\Wingguy if
>    you're on manual updates).
>    *You'll know it worked when: a Wingguy card appears on the extensions page.*
> 4. **Sign it in.** Open your portal (your bookmarked link) once in THIS browser. That's how
>    the extension knows it's you - and it's per browser, so even if it already works in
>    Chrome, a copy in Edge needs the portal opened once in Edge.
>    *You'll know it worked when: you open any LinkedIn profile, type /wg, and the Wingguy
>    panel appears.*
>
> If any screen doesn't match what I've written, stop and reply with what you see - we'll do
> it together on the call, nothing lost.

⚠ Traps that bite here (Guy-side knowledge, not for the card): the loaded folder must be the
one with manifest.json DIRECTLY inside; never leave two copies of the extension enabled
(double panels); the "Always keep on this device" pin is load-bearing - unpinned online-only
placeholders can't be read until OneDrive starts, and a browser that starts first SILENTLY
REMOVES a developer-mode extension it can't read (the failure that parked the Google lane).

### Mac variants [UNPROVEN - walk them live with the first Mac client, then freeze]

Same skeletons; Finder instead of File Explorer; OneDrive pin wording is **"Always Keep on
This Device"** (field-proven - it's how Julian has synced since 2026-08-13). Do NOT send a
Mac card cold.

### Guy's wrap-up, any lane

- [ ] Client confirms the "you'll know it worked when" of their last step.
- [ ] OneDrive lane: the journey preflight now shows "extension updates DONE" for them - it
      checks the Provider/Ref fields before every session. The zip lane stays manual by design.
