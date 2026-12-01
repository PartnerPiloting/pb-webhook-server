# Working in this repo

## There are several checkouts of this repo

`pb-webhook-server` (dev), `pb-webhook-server-dev`, `-hotfix`, `-release`, plus temporary worktrees
under the session scratchpad. They all share one `.git`. So "the file" is ambiguous: the copy in
front of you can be months behind `main`, and a feature branch usually is.

**Never judge a file's current state from the copy in your working tree.** Read it from the remote:

```
git fetch origin && git show origin/main:<path>
```

Local `main` in these checkouts is ancient and does not track reality. Always compare against
`origin/main`.

## The client playbook - docs/client-playbook.md

Client-facing content, served one topic at a time by the `wingguy_learn` MCP tool
(`services/wingguyGetStartedMcp.js`). Topics are `## ` headings; the tool splits on them and serves
the body verbatim as Guy's own words.

Before adding a topic:

```
git fetch origin && git show origin/main:docs/client-playbook.md | grep "^## "
```

- **Match on subject, not title.** A topic named something else that covers the same ground is a
  duplicate. Read the neighbouring topics before writing.
- **Edit it against `origin/main`**, in a temp worktree, then push to `main`. Topics added on a
  feature branch get stranded and later rewritten from scratch by someone reading a stale copy.
- **House style:** plain spaced short dash ` - `, never an em or en dash. Australian English.
  Client-facing wording is always "instructions", never "rules".
- **Show Guy the finished topic before committing** - this ships straight to clients on deploy.
- To review the playbook whole: `node scripts/build-playbook-page.js` renders every topic onto one
  page in journey order, with a word count per topic so thin coverage is visible. Output is
  git-ignored. Re-run it after any playbook edit.
- Voice is Guy in the first person, except claims about how good Wingguy is, which stay third
  person ("Guy reckons..."). The tool must never praise its own drafting.

## Sentences clients are told to type - content/client-phrases.json

Any sentence a client is told to type into their Claude - a tour beat's "say where are we up to", an
email's "open a chat and say help me set up my Linked Helper machine" - goes in
`content/client-phrases.json` **before** it goes into the email or topic. `utils/clientPhrases.js`
stamps each phrase into the description of the tool that answers it, so a tool can never be left not
knowing about a sentence we promised a client.

```
node tests/client-phrases.test.js
```

That checks the description quotes the phrase, the real matcher lands it on the right topic, and every
doc the registry names still contains it. **It cannot check whether a client's Claude will choose the
tool** - nothing can, from here - so every new phrase also gets typed into a fresh chat once before it
ships. On 19 Sep 2026 "help me set up my Linked Helper machine" got the August Windows-laptop answer
back from memory, confidently, because nobody had.

## "Wingguy first" - content/wingguy-first.json

Claude.ai answers from its own memory BEFORE it loads connector tools (proven with server logs, 19
Sep 2026), so a registered phrase is not enough - the client's Claude has to be told to ask Wingguy
first. On onboarding day that is a preferences paragraph, a memory line, an opener habit ("where are
we up to?") and a canary: new chat, "help me set up my Linked Helper machine", first line must read
"Loaded tools". The one copy of those words is `content/wingguy-first.json`. The concierge run sheet
mints them onto the page; the checklist and the connector install message repeat them.

```
node tests/wingguy-first.test.js
```

That fails when any copy drifts. Edit the JSON, run the test, bring the docs it names into line.
Never put the texts in a doc the test does not know about.

## When a way of doing things changes - content/retired-terms.json

A method change is not done until every doc describing the old way says so. The machine method
changed on 10 Sep 2026 and the old Windows-laptop text sat on main looking current for nine days,
while a Claude memory page served it to Guy as the answer. So, when a method is retired:

1. Put a `Method status:` line at the top of the doc(s) that describe the current method - what is
   current since when, and what it supersedes. `docs/linked-helper-machine-setup.md` is the model.
2. Move the old text under a heading containing RETIRED or SUPERSEDED, or delete it. Never leave it
   in place with a date on it - a date does not read as "wrong".
3. Add the old method's distinctive words to `content/retired-terms.json`.

```
node tests/retired-terms.test.js
```

That names every client-facing doc that still uses one of those words (zero tolerance) and every
operating doc that uses one outside a retired section. Run it whenever a doctrine changes and
before any playbook or run-sheet edit.

## Temporary worktrees

Use one whenever you need a clean copy of `main` while a checkout is dirty. Rules:

- Create it under the session scratchpad, never inside the repo.
- **Remove it in the same session:** `git worktree remove --force <dir>`
- Windows marks the worktree metadata read-only, so `git worktree remove` and `git worktree prune`
  both fail with "Permission denied" and the registrations silently pile up. When that happens, run
  `node scripts/prune-worktrees.js --delete`, which clears the read-only flag first.
- Never delete a worktree with uncommitted changes without showing Guy what is in it.

## Testing

There is no local dev loop. Changes are verified on cloud deploys - `main` is production, the
`staging` branch is staging. Do not tell Guy to run the server locally.

## The tour - docs/client-tour.md

The guided route through getting started, served by `wingguy_learn` tour mode ("where are we up
to?" = status, "continue" = next beat). Beats are `## ` headings; bookmarks are per-client BY BEAT
NAME (wingguyLearningStore, Postgres), so beats can be edited, reordered or inserted any time
without scrambling anyone's place. Same rules as the playbook: Guy's voice, altitude-controlled
(depth stays in the playbook topics - beats point down into them), show Guy before committing,
edit against origin/main.

## The browser extension - wingguy-extension/

Guy's own Chrome loads it **unpacked from `C:\Wingguy`**, NOT from any checkout. Editing
`wingguy-extension/` in a working tree changes nothing in his browser, and neither does editing it
in the repo he happens to have open. Every client machine has its own equivalent local folder.

**Always bump `manifest.json`'s version.** The updater compares versions and does nothing when they
match, so content changed without a bump reaches nobody - it is not a cosmetic field.

**After pushing an extension change, get it onto Guy's machine in the same session.** The scheduled
task runs every hour at five past (since 2026-09-17 - it was once a day at 03:00, which is how that
day's fix missed him), so a change reaches every machine within the hour on its own. Tell Guy and
clients "within the hour", never "tomorrow". But Guy usually tests straight away, so don't make him
wait: once the Render deploy has finished (the updater pulls from the deployed server, not from
git), run:

```
cmd //c "%LOCALAPPDATA%\Wingguy\run-update.cmd"
```

Safe to run any time - it prints `server=x local=y`, and exits doing nothing when they match. It
holds Guy's portal token, which is why the command lives there and not in this repo. Then tell him
to hit reload on the Wingguy card in `chrome://extensions`: the files change on disk, but Chrome
keeps running the old copy until it is reloaded.

**`scripts/ship-extension.js` is NOT the fleet.** It covers only the OneDrive lane (2 clients). Most
machines are on the pull-updater lane and never appear in its output - reading it as coverage is
wrong. The real fleet is `public.wingguy_extension_checkins` in Postgres. Note `ship-extension.js`
copies from the WORKING TREE and `dotenv` reads `.env` from the CWD, so run it only from a clean
worktree at `origin/main` - from a stale checkout it ships an OLDER build and rolls clients back.

## "What can I do with Wingguy?" - content/wingguy-capabilities.json

`content/wingguy-capabilities.json` is the ONE list of everything a client can do, each line with
the sentence to say and the tools behind it. `utils/wingguyCapabilities.js` generates two things
from it, and there is no second copy of the words:

- the **chat answer** (`wingguy_vision`): a CARD, five or six lines - one sentence on what it is, the
  page link, what is new, what they still have to switch on, one thing to try. Never a list of the
  parts: the first version put every line in the chat (a wall of text, 9 Nov 2026), the second
  listed the eight parts and Guy said "still too much text" (10 Nov). The client's Claude paraphrases
  whatever it is handed, so the only lever is how much it gets. The test caps the word count.
- the **full page**, knowaguy.com.au/what-wingguy-can-do (`routes/marketingRoutes.js`): THE STORY - the
  sections are ten steps in the order a stranger becomes someone you know, each lead read in full and
  explaining its own terms (a new client does not know what a campaign or Linked Helper is), the
  sentences folded under each step, a map at the top, tap a sentence to copy it, a search box.
  **Guy narrates the page**: "I" is Guy, Wingguy is always named or "it" - the test enforces it.

Never hand-write capability lines into the tool or the page.

**Built a new tool? It needs a line there before it ships** - add it to the `tools` of the line
that describes it, or write a new line with `"added": "<today>"` (it shows as **New** for 30 days,
then drops the flag by itself), or put it in `not_shown` with the reason (Guy-only tools).

```
node tests/wingguy-capabilities.test.js
```

That reads the tools the connector really registers and fails on any the list does not know about,
on any the list names that no longer exist, and on any sentence not in
`content/client-phrases.json`. On 9 Nov 2026 the hand-written answer still said leads arrive by
copy and paste and never mentioned the Linked Helper machine - this is why it is now a list.

## Where a client's Linked Helper machine is rented - content/machine-suppliers.json

Three suppliers in order (Guy, 1 Dec 2026): OVH Sydney first, Binary Lane second, Vultr third - the
first with a machine in Australia on the day. The client steps are `content/site/your-machine.html`
and the playbook topic YOUR LINKED HELPER MACHINE; the prices they state are in
`content/machine-suppliers.json`, and the test fails when the pages and that file disagree.

Two things watch the suppliers so nobody has to remember to look:

- `services/supplierWatch.js` runs on the server every hour: stock and price from OVH's and Binary
  Lane's public lists. It emails Guy only on a change seen twice running. One pass by hand:
  `GET /api/cron/supplier-watch?dry=1` (Bearer PB_WEBHOOK_SECRET) - it also says where to send a
  client today. To answer "is OVH in stock?", call that, don't guess.
- `scripts/check-supplier-screens.js` opens OVH's order page in headless Chrome and checks the
  words and the 12-month default the steps depend on. It runs weekly as a scheduled task on Guy's
  computer and reports to the server, which emails Guy when the finding changes.

Screens behind a login (Binary Lane, Vultr, OVH's payment pages, Linked Helper) are checked by the
next client who walks them - the onboard skill asks at every wrap.

```
node tests/supplier-watch.test.js
```

When a price or a screen changes: the renting page, the playbook topic, stop 8's "What it costs",
then the JSON - together.
