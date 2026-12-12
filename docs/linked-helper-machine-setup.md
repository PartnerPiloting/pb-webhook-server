# Linked Helper machine setup - the client's VPS, and how it heals itself

> **Method status: CURRENT since 10 Sep 2026.** Every client's Linked Helper runs on a small Ubuntu
> VPS at Binary Lane, built by `scripts/linked-helper/setup-ubuntu-vps.sh`. This doc describes that
> method; nothing else is to be built. **Supersedes:** the Windows laptop method of August 2026
> (netplwiz, powercfg, the keepalive task, Chrome Remote Desktop), kept at the very end under RETIRED
> for the record only. When the method changes again: update this line, move the old method under
> RETIRED, add its terms to `content/retired-terms.json`, and run `node tests/retired-terms.test.js`
> - it names every doc still describing the old way.
>
> **Supplier status: CURRENT since 1 Dec 2026 (Guy).** A NEW client machine is rented from the first of
> these with stock in Australia on the day: (1) OVH Sydney VPS-2 (A$15.40 a month inc GST, no commitment),
> (2) Binary Lane std-2vcpu (A$21.56), (3) Vultr Sydney 2 vCPU / 4 GB (about A$33). Binary Lane sold out
> everywhere on 1 Dec 2026; the machines already there stay there. Where this doc says "Binary Lane" for
> the purchase, read "the supplier" - the build itself is the same. **Supersedes:** Binary Lane as the only
> supplier (9 Sep - 30 Nov 2026). **OVH client build PROVEN 5 Dec 2026** (David Gould, VPS-2, Ubuntu
> 26.04). OVH has no key box at purchase, so the client adds our key by "Reinstall my VPS" - steps 9-12
> on knowaguy.com.au/your-machine - and the key lands on user `ubuntu`, not root. Run the build as
> `ubuntu` with sudo; since 5 Dec the script copies the key to root and renames the machine
> `linkedhelper` (and stops cloud-init putting the vps-... name back), the two things done by hand on
> David's day. Everything after that is the same as Binary Lane.

**Why this exists:** the common failure is not dramatic. The machine restarts, nobody is signed in,
Linked Helper never reopens, and the client's collection is dead for weeks before anyone notices.
Roland's ran dead for ten weeks on his own laptop. Luke's stopped when a trial lapsed. A machine
that lives in a data centre, restarts itself, backs itself up and reports in every five minutes
closes that hole - and the client never has to open it.

**The shape, in one paragraph.** The client buys the machine - the playbook topic YOUR LINKED
HELPER MACHINE walks them through it in ten minutes; concierge clients do it in step 5 of the run
sheet with Guy driving. Guy builds it alone with one command, and a second command gives the client
a web link to it. It joins Tailscale by name (Guy's own way in), Linked Helper autostarts, the
watchdog restarts it and presses the runner, the backup lands in Drive at 02:30 and a daily watcher
emails Guy if it stops, and the machine writes its own health onto the client's record. The client
then opens their link and signs in to Linked Helper (with a login Guy has already registered and
checked is local - see "New client: the Linked Helper login and the cloud check") and LinkedIn by
themselves - no call needed -
and the machine imports any waiting history and builds the ONE connect campaign on its own. What
still takes a sitting with Guy is making that campaign theirs before it starts: the note, the
batch size, the days, the search (since 29-30 Sep 2026).

---

## The Ubuntu VPS - the only method since 10 Sep 2026

★ **Every client's machine is a small Ubuntu VPS at Binary Lane** (binarylane.com.au), bought by
the client in their own account on their own card, so it is theirs and the exit is clean: the
2 vCPU / 4 GB / 60 GB plan, about A$19.60 a month before GST, any Australian city (same price, same
speed - the client's own if it is on the list), the newest Ubuntu LTS, hostname `linkedhelper`,
the wg_clients SSH key added at purchase. The client-facing purchase walk-through is the playbook
topic YOUR LINKED HELPER MACHINE; the concierge run sheet buys it in step 5. No proxy - one client
per VPS is its own Australian IP. Guy's access is RDP over Tailscale; the client's is a web link
(both below).
(History: the 29 Aug direction was an OVH Sydney VPS at about A$7, and Guy's own machine was built
there on 1 Sep; Binary Lane replaced it from the first client build on 9 Sep 2026.)

**The build is `scripts/linked-helper/setup-ubuntu-vps.sh`** - one command on a fresh VPS installs
the desktop, remote access, Linked Helper (their official .deb), auto-login, the watchdog
(`lh-watchdog.py`, the Linux port of the proven Windows presser + title health check), and a 03:00
nightly maintenance reboot. A script rather than a snapshot because snapshots do not move between
provider accounts and each client owns theirs.

### Nightly backup - PROVEN END TO END 1 Sep 2026

`scripts/linked-helper/lh-nightly-backup.sh`, cron at **02:30** (deliberately before the 03:00
reboot, while the machine is quiet). Sequence, all unattended:

**stop Linked Helper -> archive `~/.config/linked-helper` (caches excluded) -> upload to Google
Drive -> restart Linked Helper -> watchdog presses "Start campaigns runner" within 5 min.**

Watched live on Guy's machine: 1.8 GB of data compressed to **856 MB**, uploaded in ~60 s, LH back
up, and the watchdog logged `press result: CLICKED <BUTTON>` -> `state: RUNNING`. **LinkedIn stayed
logged in through the restart** - no re-verification, which matters because it means the nightly
cycle costs nothing in disruption. Keeps 21 days, prunes older.

Why stop LH first: its own backup feature refuses to run on an open account, for the same reason a
copy would be unsafe - the database is mid-write. The archive is a data-directory copy, not their
`.lhd2` format; for **disaster recovery onto a NEW machine the supported `.lhd2` export is still
the right artefact**, so keep taking one occasionally until that too is automated (it needs the
same DevTools button-press trick).

⚠ **Exclusions matter more than they look (fixed 3 Sep 2026).** The archive ballooned 897 MB ->
1.4 GB overnight. Cause: Linked Helper writes a **292 MB `lh.db.backup.<version>.archived.lhd2`
every time it self-updates**, and those piled up alongside our own `.imported.lhd2` from the
migration - 876 MB of stale copies. The nightly job was also packing up the **Linked Helper program
itself** (`Instances/`, 676 MB), which is a free download and never needs backing up. With both
excluded the archive is **292 MB** - and the only thing that actually matters, `lh.db` (1.2 GB
uncompressed), is verified present. ⚠ tar patterns match the member name as stored, so
`--exclude="./.config/..."` silently matches nothing; use `--exclude="*/Instances"` plus
`--exclude="*/Instances/*"`.

Drive credentials go on per machine with `lh-rclone-credentials.sh` (Guy's own Google OAuth client,
project "Linked Helper backups", since 8 Sep 2026). It validates the secret and tests a real upload
before leaving anything in place - a secret pasted seven times into a hidden prompt killed every
backup from 9 to 19 Sep, and nothing said so. The publishing status on the Google Auth Platform
page must stay "In production": in "Testing" the refresh tokens expire after seven days.

⚠ Bug found and fixed the same evening: the watchdog re-read the window title 8 s after pressing,
catching a transient `LinkedIn logged out` mid-refresh. Now 20 s.

### ⚠⚠ Watchdog bugs found 7 Sep 2026 - it could NEVER start a stopped Linked Helper

Found while testing the tidy-up, after a throttled upload left LH down for ~30 min and the watchdog
sat through six cycles doing nothing.

**1. `pgrep -f 'linked-helper'` matched its own shell.** The command line of the shell running that
very pgrep contains the string, so `lh_pids()` never returned empty, the watchdog always concluded
LH was running, and **the "start it if it's down" branch had never once executed.** Invisible until
now because the desktop autostart covers the boot case - this was the first time LH was down while
the machine stayed up. Fix: the `[l]inked-helper` bracket trick.

**2. It decided from processes, not from the window.** Stray child processes with no instance window
left it doing nothing at all. Now it reads the window title first and starts LH whenever the state
is `NOT OPEN`, regardless of what processes exist.

**3. A fixed 60 s wait after starting landed mid-load** ("Initializing.../Loading...") and wasted the
cycle. Now polls up to ~3 min until the state settles to IDLE or RUNNING.

**4. It restarted Linked Helper under anyone trying to sign in (found 29 Sep 2026, Roland Illyes).**
Rule 2 meant "no instance window = kill and restart". A machine nobody has signed in to never has
an instance window, so that was every cycle - Roland's Linked Helper had been killed and restarted
every few minutes for two weeks, and anyone signing in on it would have had the window vanish
mid-password. Three rules now, in `lh-watchdog.py`:

| The machine is... | The watchdog... | Machine Status reads |
|---|---|---|
| never signed in (no `Partitions/linked-helper-account-<id>-main`) | keeps the Launcher open and waits; kills nothing | `WAITING FOR SIGN-IN` |
| signed in, instance closed, **someone on the screen** | holds off for up to 30 minutes (an import needs the instance closed), then restarts anyway | `NOT OPEN - IN USE` |
| signed in, instance closed, nobody there | restarts it, as before | `NOT OPEN`, then what it became |

The 30-minute limit is deliberate: a browser tab left open for days must not stop a dead Linked
Helper being restarted.

**5. It learns the account number (29 Sep 2026).** A machine is built before its owner signs in,
so `LH_ACCOUNT_ID` starts as a placeholder (`000000`, `1`). Once they sign in, the watchdog reads
the real number from the partition folder and writes it into `/etc/linked-helper-machine.conf` and
the desktop autostart - the hand-patch-and-reboot step after every first sign-in is gone. It only
adopts when there is exactly one account on the machine; it never guesses between two. The config
file is `root:lh 664` for this. **A machine built before 29 Sep needs that permission set once**
(`chown root:lh /etc/linked-helper-machine.conf; chmod 664 ...`) and the current watchdog copied on;
until then its status says `account-learned:<id> (config locked)` every cycle.

### ★ New client: the Linked Helper login and the cloud check (since 30 Oct 2026)

**Why this exists.** Since late October 2026 Linked Helper deals some new accounts its
**cloud** storage version at random - an A/B test, unannounced, with no choice offered. Our
machines only work on **local** storage: the campaign builder, the watchdog's campaign checks,
the Monday numbers, missed-lead diagnosis and the nightly backup all read `lh.db` on the
machine, and on a cloud account that file stays at 0 bytes forever. Cloud also costs the client
double (Standard $29.90 a month against $15). Joshua Tunstall was the first, found 29 Oct 2026
only when his campaign would not build. Everything below comes from support ticket 508186
(Tatyana Zemtsova) and ticket 508233 (Evgenii Dzhurov), 29 Oct 2026. Linked Helper says the test
is temporary and a clear choice for customers will follow; when it does, this section shrinks
to "choose Local".

**The facts this rests on (all confirmed by Linked Helper support):**

- Cloud or local is decided **the moment the first LinkedIn account is added** to a new Linked
  Helper login. Registering alone decides nothing.
- Any LinkedIn account will do for that moment - **a made-up email that is never opened** is
  enough. The launcher then shows the type.
- **The tell:** a small cloud symbol on the LinkedIn account's picture, and on the licence tag
  ("trial pro"), in the launcher's LinkedIn Accounts list. No cloud symbol = local.
- ⚠ **The Buy-new price is NOT a test before a LinkedIn account exists.** An empty workspace
  shows cloud prices whatever it will become (tested 29 Oct on a spare login). Only use the
  price once a LinkedIn account is in: Standard 1 month $15 = local, $29.90 = cloud; Pro $45 =
  local, $59.90 = cloud.
- If it comes out cloud, **support switches the login** to local. Then a **new workspace** is
  made - **after** the switch, never before, or the new workspace is cloud too. The old
  workspace keeps its cloud stamp for good.
- **The trial.** Adding the first LinkedIn account creates the 14-day trial licence; the 14 days
  only start at the first campaign launch. In a new local workspace a fresh trial appears by
  itself. If the client's real account ever turns up with no licence, the trial can be switched
  between accounts in the launcher, or support adds one by hand - they offered.
- Support works 24/7 and has answered within the hour every time. Only contact them when it is
  cloud - not for every client.

**The routine, client "Sarah" (who does each step in bold):**

1. **Sarah** buys her machine from the step-by-step email, sends the Primary IP. The email
   promises "a day or two".
2. **Guy** pastes the IP to Claude: "build Sarah's machine".
3. **Claude** builds it (one command, about 30 minutes), makes her web link, then emails Guy:
   "Sarah's machine is built - your turn, two minutes."
4. **Guy, two minutes, on Sarah's machine** (her web link, or RDP). In the launcher:
   - **Register** - Sarah's real email, a temporary password Guy makes up.
   - **LinkedIn Accounts > Add account** - any made-up email and password. Do NOT open it.
   - Tell Claude "done".
   Claude never registers an account or types a password - that line is fixed.
5. **Claude** reads the screen for the cloud symbol.
   - **Local (the usual case):** Claude archives the made-up account and drafts Sarah's handover
     email, then emails Guy "Sarah's handover is ready".
   - **Cloud:** Claude drafts the switch request to support (Sarah's Linked Helper email and
     account id) and emails Guy "please send this". Guy sends it. When support confirms, Claude
     adds a new workspace, **switches into it** (Add workspace does NOT switch you - pick it in
     the workspace list after), archives the made-up account, drafts the handover, and emails
     Guy "Sarah's handover is ready". If Claude's clicks don't take, the email to Guy says which
     clicks to make instead - about a minute.
6. **Guy** opens the handover draft, types the temporary password where it says
   [TYPE THE PASSWORD HERE], and sends it.
7. **Sarah** opens her link, signs in to Linked Helper with that login (not Register), changes
   the password, adds her real LinkedIn account and types the code from her phone.
8. **The machine** builds her campaign within minutes. Claude checks: no cloud symbol, `lh.db`
   growing, a trial licence on her account. Missing trial: switch it across from the made-up
   account, or one line to support.
9. **Guy and Sarah** make the campaign hers, as always.

Everything that reaches Guy comes by **email**, never a phone notification. If any step fails,
the email says what failed and what is needed - Guy never has to check or poll.

**Not built yet (owed, 30 Oct 2026):** the emails to Guy at steps 3, 5 and 8; a watchdog check
that reads the storage type and licence from the launcher log every five minutes and emails Guy
if an account is cloud or unlicensed; the wording changes to the machine-purchase email ("a day
or two"), the machine-ready email and the open-your-machine page ("sign in with the login I've
set up", not register). Until they are built, Claude does steps 3, 5 and 8 inside the chat.

⚠ **Reading the launcher log:** its account lines carry `"storageType":"cloud"|"local"` - and the
client's **LinkedIn password in plain text**. Grep for the field; never print or copy whole lines.

### Fixing an account that already came up cloud (Joshua Tunstall, 2 Nov 2026)

For a client who signed in before this routine existed and was dealt cloud. Do it **on a call**,
with Guy clicking over RDP and the client only typing their LinkedIn password and phone code.

1. Support switches the Linked Helper login to local (ask; confirm the reply says switched).
2. Launcher, **LinkedIn Accounts**: archive the LinkedIn account in the old workspace (or just
   close it - support says either is fine; archive avoids confusion).
3. Workspace list (below the "First steps" box) > **Add workspace** > Add. Then pick the new
   workspace in the list - Add does not switch to it. Check the name on the left.
4. **LinkedIn Accounts > Add account**: the client signs in to LinkedIn; LinkedIn texts a code.
5. Check: no cloud symbol; a trial licence on the account (if not, support adds one).
6. After the call (Claude): point the machine's autostart and watchdog at the NEW account id,
   rebuild the campaign with the client's saved settings (the first-run job has removed its own
   cron line and will not rebuild it), and check `lh.db` is growing.

### Moving a client off Linked Helper on their own computer (PROVEN 5 Dec 2026, David Gould)

For a client who already runs Linked Helper on their own PC (Paul Faix and Owen Pyrah, as at Dec
2026). Their history comes across: everyone invited, every connection, every campaign. One call,
about an hour with the build running in the middle. What happened on David's day, in order:

1. **They buy the machine** from the client steps, including adding our key (OVH steps 9-12). You
   build it as for anyone. **Skip the "Register a login and check for cloud" routine above** - they
   already have a Linked Helper login, so nobody registers anything. Their account predates the cloud
   test; check it is local anyway once they are in (`storageType` in the launcher log, below).
2. **On their PC, campaigns stopped FIRST, then the backup.** The account window closed, back to the
   launcher (the first screen); Linked Helper calls the export a **backup** and it is made from the
   launcher only. It is a `.lhd2` file - David's was 11 MB for a 37 MB database. Anything the PC
   does after the backup never reaches the machine, so check nothing ran after its time stamp.
   **From here on the PC copy is never opened again** - two copies on one LinkedIn account is how
   accounts get flagged. Uninstall it, or at least turn off its autostart.
3. **The file reaches the machine by link:** they upload it to Google Drive (or OneDrive, Dropbox),
   share it "anyone with the link", and tell their Claude "put this file on my machine" with the link
   (`wingguy_send_file_to_machine`). The machine fetches it into `~/Downloads` within the hour -
   David's arrived 16:07, proven. Fallback: copy it to `/home/lh/` yourself.
4. **They open their web link and sign in to Linked Helper with their EXISTING login.** Their
   LinkedIn accounts appear, licences included (David's Standard came across with them).
5. **They start ONE account, with "Open and run campaigns".** Never "Open on remote machine" - that
   runs the account on ANOTHER computer, which would be their PC. Leave any second account (David
   had a lapsed one) alone: the machine only adopts and imports when exactly one account is running.
6. **The LinkedIn password Linked Helper saved can be stale.** It fills it in by itself and LinkedIn
   answers "Wrong email or password" - it looks like a stall. They clear the box, type the current
   password themselves, and type the phone code. Nobody types it for them.
7. **The machine does the rest** (`lh-first-run.py`): within three minutes of the account starting it
   adopts the account number, imports the backup (Linked Helper closes and reopens once), and builds
   recipe 03. `/var/log/lh-first-run.log` ends `finished - done - history imported, campaign built`.
8. **Everything arrives PAUSED** - their old campaigns and the new recipe 03. Choose which one runs
   with them, then and there. David's: his own "Next Chapter" ran; the 2025 campaign (a year-old
   backlog) and the template one stayed paused.

### The machine finishes its own setup (29 Sep 2026 - UNPROVEN until Roland Illyes's first run)

**Why:** after a client signed in, three jobs were left and all three needed Guy - the import, the
account number, the campaign. Guy: "the problem with this approach is that I need to be involved."

**What happens now.** The client signs in to Linked Helper and to LinkedIn - the two things only
they can do. Within about three minutes `lh-first-run.py` (root, from `/etc/cron.d/lh-first-run`)
notices, and:

1. imports their old copy's export, if a `.lhd2` for THEIR account is waiting in Home, Desktop or
   Downloads (Linked Helper closes and reopens once - the client's page tells them to expect it);
2. builds the connect campaign;
3. leaves "Your machine is ready - read me.txt" on the desktop and a box on the screen;
4. removes its own cron line.

**The import replaces what is on the machine, so it is fenced:** only an export whose header names
this machine's account; only when the machine has NO campaigns (one it cannot read counts as having
some); a safety export first, kept in `/var/backups/lh-first-run/`; two tries at most.

**How Guy sees it, since nobody tells him:** Machine Status ends `setup waiting - ...`, then
`setup done - history imported, campaign built`, or `setup STOPPED - <why>`. Log:
`/var/log/lh-first-run.log`. State: `/var/lib/lh-first-run.json`. Dry run: `lh-first-run.py --plan`.

**Putting an export where it will be found:** copy it to `/home/lh/` as user `lh`. Any file name.

**An existing machine** needs `lh-first-run.py`, `lh-lhd2.py`, the current `lh-watchdog.py` and the
cron line copied on - `setup-ubuntu-vps.sh` does all of it for a new build. ⚠ Roland's machine had
no `lh-lhd2.py` at all until 29 Sep, so its nightly supported-format export had never run either.

**Proven after the fix:** LH killed outright -> watchdog started it -> waited for settle -> pressed
"Start campaigns runner" -> `Running campaigns... | LinkedIn logged in`. The first press right after
a cold start can return `NOT FOUND` (screen still drawing); the next 5-minute cycle gets it.

### ⚠ Google Drive throttling holds LH down - backup reordered

7 Sep: a manual daytime backup stalled on `rateLimitExceeded` from Google and, because the old
script restarted LH only *after* the upload, campaigns stayed down for the whole transfer. **The
upload never needed LH stopped.** Now: stop -> tidy -> archive (~10 s) -> **restart LH** -> upload.
Downtime is seconds, not the length of the transfer. Upload also gets `timeout 40m`, `--retries 3`
and a drive pacer so a throttled transfer fails cleanly instead of hanging forever.

Resolved 8 Sep 2026: Guy's own OAuth client replaced rclone's shared one (above). And since 19 Sep
the backups are WATCHED: the nightly job writes `/var/lib/lh-backup-state.json`, the watchdog carries
it on its report, the client's row shows `backup ok 14h ago` / `backup FAILING` / `backup NOT
INSTALLED` at the end of Machine Status, and `services/lhBackupWatch.js` emails Guy at 06:00 when
any machine has gone two days without a good upload. A clean fleet sends nothing.

### Nightly tidy-up (added 7 Sep 2026)

Linked Helper parks a ~292 MB `lh.db.backup.<version>.archived.lhd2` on every self-update and never
removes them - 1.17 GB had accumulated in a week, and disk went 23% -> 40%. The nightly job now
keeps the **most recent** one (LH's own safety net if an update goes bad) and deletes the rest once
older than 3 days, plus our `.imported.lhd2` migration artefact. Runs while LH is stopped, so the
files are safe to touch, and `lh.db` itself is never a candidate. First run freed 584 MB.

### The machine fills in its own client record (built 10 Sep 2026)

Every machine's watchdog already posts a status report at the end of each five-minute cycle when
`/etc/linked-helper-machine.conf` carries `REPORT_URL` and `REPORT_SECRET`. The server end is
`routes/linkedHelperMachineRoutes.js`: it verifies the secret against the client's **Machine
Report Secret** field and writes onto their Clients row **LH Account ID**, **Machine Address**
(hostname + public IP), **Machine Tailscale** (name + 100.x), **Machine Status** (one line: runner
state, LinkedIn state, LH version, launcher, disk, what the watchdog did) and **Machine Last
Seen**. So the record fills itself in and a machine that goes quiet shows as a stale last-seen in
Airtable - the fleet health signal, no remoting in.

**Wiring a machine (once per client, ~2 minutes):**

1. Mint a secret (any 24+ random characters, e.g. `openssl rand -base64 24 | tr -d '/+='`).
2. Put it on the client's row: `node scripts/set-client-flag.js --client=<Client-ID>
   --field="Machine Report Secret" --value=<secret>` (Render one-off job - needs the server env).
3. Pass `REPORT_URL=https://pb-webhook-server.onrender.com/webhooks/lh-machine/<Client-ID>` and
   `REPORT_SECRET=<secret>` to `setup-ubuntu-vps.sh` on a new build, or on an existing machine set
   the two lines in `/etc/linked-helper-machine.conf` (mode 644 - the watchdog runs as `lh`; the
   secret only lets a machine write its own status line, nothing else).
4. Prove it: `systemctl start lh-watchdog.service`, then `GET /webhooks/lh-machine/<Client-ID>`
   shows `last_seen` just now, and the row's Machine Status reads the same as the window title.

Two fields stay human because the machine cannot know them: **Remote Access Method** and
**Remote Access Consent Date** - set at the build-session wrap (the onboard skill says so).
Never write the machine fields by hand; if they are blank a day after a build, the wiring above
was skipped.

### Standard campaigns by script (PROVEN 11 Sep 2026)

**ONE campaign by default (Guy, 25 Sep 2026).** `lh-build-campaigns.sh` with no arguments builds only
recipe 03, the connect campaign: connection request, keep only who accepts, extract them into Wingguy,
where they are scored and worked on Thanks for Connecting. That is the whole method now. Recipes 01
(visit and extract - used to wake up a client's existing network) and 02 (top scorers - the old
score-first route, for a narrow-audience client) stay installed and are built by name when needed:
`lh-build-campaigns.sh visit-and-extract`, or `--all`. Recipe 03 carries Guy's own name and connection
note - rename it and rewrite the note in the client's words in the UI straight after building.

Nobody builds campaigns by hand or from a CSV template any more. `lh-build-campaigns.sh` (installed
by the build) asks the running instance to create each campaign in
`/usr/local/share/linked-helper/campaigns/*.json` through Linked Helper's own create command - the
same one the "Create campaign" button uses - with the client's webhook address filled from
`/etc/linked-helper-machine.conf`. Idempotent by campaign name, so running it twice is harmless; an
ARCHIVED campaign does not count, so re-running after an archive creates it fresh (LH cannot delete,
only archive). It refuses while an action is mid-flight ("Running campaign #N" in the title).

**It is a post-login step, not part of the unattended build:** the campaign attaches to the
LinkedIn account row that only exists after the client has logged in once. Since 29 Sep 2026 nobody
has to run it by hand on a new machine - `lh-first-run.py` runs it within minutes of the client's
first sign-in (see "The machine finishes its own setup"). Run it yourself only on a machine that
was already signed in before then, or to build a second campaign by name.

**The built campaign is a TEMPLATE, and it goes through with Guy before it starts (Guy, 30 Sep
2026).** Recipe 03 is Guy's own campaign: his connection note signed with his name, 25 invitations
a batch with a 6-hour rest, Tuesday to Thursday 10:00-13:00 and Saturday 07:00-11:00 machine-local.
It cannot send while its queue is empty, so nothing goes out before the sitting - but started
un-reviewed it would send under Guy's name. The machine move is self-serve; the campaign is not.
The client's page for it is knowaguy.com.au/your-campaign. Whether `create` leaves the campaign
paused is NOT yet checked - `lh-campaigns.py list` prints paused/running.

Source of truth for the recipes = `scripts/linked-helper/campaigns/` in the repo. Recipe 1 = visit
and extract (from Guy's campaign 33 + the playbook), 2 = TOP SCORERS (Guy's campaign 32, his own
messages - the client rewrites them in the UI), 3 = Fractional in profile (Guy's campaign 40).
To make a recipe from any campaign: `lh-campaigns.py export <id> --out x.json` (webhook swapped for
the placeholder, hours converted to local, with a check that it rebuilds the exact rows).
Other commands: `list`, `show <id>`, `diff <a> <b>`, `plan <recipe>`.

How it reaches Linked Helper: the instance's DevTools port -> its interface page -> the webpack
bundle's require (`self.webpackChunk_linked_helper_front.push(...)`) -> the data-layer singleton
(found by TEXT, `async _callWriteImpl`, never by module id) -> `callWrite("people.campaigns.createCampaign", ...)`.
Working hours are stored in UTC minutes; recipes are written in the machine's local time and
converted. Every action must carry `target: []` and `excludeList: []` or the engine throws
"invalid `people`".

⚠ **Never enumerate `mainWindowService.mainWindow / browserWindow / window / contentWindow`
from a probe.** They are @electron/remote proxies; enumerating them raised "An object could not be
cloned" in the main process, a modal error box appeared, DevTools hung and the instance exited
(Guy's box, 11 Sep 2026). The watchdog's normal path recovered it, LinkedIn stayed logged in.

### When Linked Helper will not open: slow retry, no pausing needed (since 30 Nov 2026)

**What it does:** if the watchdog starts Linked Helper 3 times in a row and no instance window appears, it
stops trying every 5 minutes and tries once an hour instead. The first start that works clears the count, and
the 5-minute rhythm is back by itself. Before every start it clears the Chromium temp folders earlier starts
left in `/tmp` (`.org.chromium.Chromium.*`, `scoped_dir*`). The report still goes every cycle; the status
shows `did: retry-hourly` while it waits. State: `~lh/.cache/lh-watchdog-failed-starts.json`.

**Why:** Joshua Tunstall's licence ran out on 13 Nov 2026 ("No free licenses" on the launcher). The
watchdog restarted Linked Helper every 5 minutes, and each start left about 32 temp folders in `/tmp`, a
2 GB tmpfs. By about 1:30pm `/tmp` was full and the desktop crashed to the login screen, every day. Before
this, the only fix was pausing the watchdog by hand, and nothing would remind anyone to turn it back on.
Now **do not pause a machine just because Linked Helper will not open** - leave the watchdog running. When
the licence is bought, the next hourly try opens it, and the licence alert sends its all-clear.

Rolled out by file copy on 30 Nov 2026 to Guy, Roland, Alex, Julian, Matthew, Rick, Sam, Steve and Josh (old
copy at `/usr/local/bin/lh-watchdog.py.before-slow-retry`). Guy McPhee's machine was offline.

### Every campaign withdraws unanswered invitations after 30 days (since 30 Nov 2026)

**What it does:** in each campaign's "check who's already accepted invitations" step, Linked Helper can
withdraw any invitation nobody has answered after a set age. It must be ON, at 30 days. LinkedIn stops
new invitations going out once about 1,500 are left pending, and a campaign then looks alive (people
waiting) while sending nothing. Linked Helper asks about this when a campaign is built and suggests 30 days.

**Why it is enforced, not just set:** recipe 03 had it OFF (`launchAutoCancelInvites: false`), so on
30 Nov 2026 it was off on every live client campaign except two TOP SCORERS clones. A clone copies its
original, and a client can build a campaign in Linked Helper itself. Recipe 03 now has it on, and so
does every machine's morning check:

- `/etc/cron.d/lh-ensure-withdraw` runs `lh-settings.py ensure-withdraw` at 06:45 local time. It switches
  the setting on in every campaign that is not archived. A running campaign is paused for the change
  and started again, and a paused one stays paused. Log: `/var/log/lh-ensure-withdraw.log`.
- Installed by `setup-ubuntu-vps.sh` and `update-lh-machine.sh`.
- By hand: `lh-settings.py ensure-withdraw --check` lists campaigns with it off and changes nothing.
  Without `--check` it switches them on.
- A campaign's own age setting (`cancelInvitesOlderThan`, in ms) is kept; a missing one becomes 30 days.
- Rolled out by hand on 30 Nov 2026 to Guy, Roland, Alex, Julian, Matthew, Rick, Sam and Steve (17
  campaigns switched on). NOT done: Guy McPhee (machine offline) and Joshua Tunstall (cloud Linked Helper,
  which we cannot reach - set it in his campaigns by hand).

### Campaign top-ups from a search link (PROVEN 5 Nov 2026, Guy's machine)

A client hands their Claude (or the top-up page linked from the Monday numbers email) a LinkedIn or
Sales Navigator people-search link. The server (`services/lhTopUp.js`, `services/lhTopUpStore.js`,
table `lh_campaign_topups`) checks the link, picks their one live campaign and queues a job. The
machine's clipboard agent (`lh-clipboard.py`, same polling rule as the clipboard - instant while
someone is on the screen, every 5 minutes otherwise) collects it from
`GET /webhooks/lh-machine/<ClientId>/topups` and runs `lh-topup.py apply <campaign> <url>`.

What `apply` does - Linked Helper has a built-in action type **AutoCollectPeople** ("Auto-collect
people from LinkedIn": a collecting URL, a page type, a repeat interval). At the HEAD of a campaign
chain it walks the search itself and every person flows into the next step (the invite). So:
- no auto-collect step yet -> `people.actions.createAction` with `at: 0` (inserted first; proven on
  campaign 49: action 171 landed ahead of the existing step);
- one already there -> `people.actions.createActionVersion` with the new URL (proven on campaign 48).
  A new URL does NOT interrupt a collect that is running - the current search finishes first.
- then `campaigns.setCampaignPaused false` if the campaign was paused.
The repeat interval is set to a year, so a search is walked once; the next top-up replaces the URL.
Settings shape: `{collectingSource:{autoCollectSourceType:"LinkedInURL", linkedInCollectingType:
"search-page"|"sn-search-page"|"sn-list-people-page", linkedInCollectingUrl}, repeatIntervalInMs}`.

The agent then runs `lh-topup.py status` every 2 minutes and POSTs progress: people added since the
apply (`person_in_campaigns_history`, result_status 1 on the auto-collect action), their connection
degree (`person_member_distance`), and whether Linked Helper is on that step (the instance window
title names it: `action #<id> AutoCollectPeople`). Finished = nothing new for 15 minutes and not on
the step, or Linked Helper postponed the action (page credits). The final report is the email the
client gets (coach cc). First proof: 30 people in 3 minutes, 140 in 15, all DISTANCE_2, flowing into
the next action's queue.

By hand on a machine: `sudo -u lh env DISPLAY=:0 lh-topup.py check <url>` / `apply <campaign> <url>`
/ `status <campaign> <action> <since-iso>`. Playbook topic: KEEPING YOUR CAMPAIGN FED. Test campaigns 48 and 49 on Guy's instance were built for
this and should be archived once the dedup check is done.

### Access: Tailscale for Guy, a web link for the client

**Two roads, independent of each other.** Guy reaches every machine by RDP over Tailscale (settled
1 Sep 2026, below). The client reaches their own machine by a web link (decided 29 Sep 2026,
further below). Clients no longer install Tailscale or get a Remote Desktop icon.

**Every machine joins a Tailscale private network and is reached by NAME** - `lh-guy-wilson`,
`lh-julian-davis` - never by address. Pass `TS_AUTHKEY` to the setup script and it joins itself.
RDP is then firewalled to the tailnet interface only, so **port 3389 is never exposed to the
internet**.

**The key is minted per build, by script (1 Oct 2026):**
`TS_AUTHKEY=$(node scripts/tailscale-auth-key.js <Client-ID>)` from the laptop. It prints a
single-use, pre-approved key that lasts an hour and joins the machine under `tag:lh-machine`.
Behind it is a Tailscale OAuth client in `.env.local` (`TAILSCALE_OAUTH_CLIENT_ID` /
`TAILSCALE_OAUTH_CLIENT_SECRET`), which does not expire. `--check` proves the credential without
minting. Do NOT fall back to the `tailscale up` login link: it needs Guy to click it, and Steve
Nelson's build sat finished-but-unreachable for hours on 1 Oct 2026 waiting for exactly that.

**A build never pauses for a person (Guy, 1 Oct 2026).** Run it end to end - join, restart, check
Linked Helper opens, web link, check the row is reporting - with what is on the client's record.
Anything still owed (an extra sign-in address, a field only Guy can set) goes in a list at the END
and is added afterwards; `machine-browser-link.js --add=` changes who is allowed without touching
the machine. Missing information is a follow-up, not a stop.

Why this is not optional: IP-allowlisting locked Guy out **twice in one afternoon** as his home
address changed. On a client's home broadband it would be worse, and an internet-facing RDP port is
among the most brute-forced things there is. Tailscale's free tier covers 100 devices; when this
goes commercial the correct plan is their Starter tier, billed **per person, not per machine** - one
user, thirty client machines, still cheap.

Guy's laptop and the Sydney machine joined 1 Sep 2026; latency Brisbane->Sydney measured at 61 ms.
His desktop shortcut (`Sydney Linked Helper.rdp`) points at `lh-guy-wilson`.

**SUPERSEDED 29 Sep 2026 - the client's desktop icon (26-29 Sep 2026).** For three days the method
was an icon on the client's own laptop: Tailscale installed under their OWN account, the one machine
shared to them, and a `.rdp` built by `node scripts/make-client-rdp.js <Client-ID>` pointing at the
machine's 100.x address. It failed on two calls running, so it was replaced by the web link below.
Kept here only because one machine (Julian Davis) has no link yet as at 30 Sep 2026 - do not set it
up for anyone new.

#### The client's web link - the client's way in since 29 Sep 2026

**Status as at 30 Sep 2026: the method for every machine.** Five of the six machines have a link
(Guy, Roland Illyes, Rick Wong, Sam Noble, Matthew Bulat); Julian Davis is the one still to move.
It survived the 03:00 reboot and strangers are turned away at the sign-in page. **NOT yet proven: a
client signing in through it on their own computer** - Guy has opened Roland's and his own; no
client has. `Machine Icon Proven` on a client's row is that proof.

**It is a second command after the build, not part of it.** `setup-ubuntu-vps.sh` installs the
watchdog, the first-run job and the clipboard-and-file agent; the link is
`machine-browser-link.js --install`, below. Folding it into the build is owed.

**What it does:** the client clicks a link, types their email, gets a one-time code, and their
machine's desktop opens in a browser tab. Nothing installed on their side, no Tailscale account,
works on Windows, Mac and iPad. Guy's own way in (Tailscale + RDP, above) does not change.

**Why:** every step a client took to reach their own machine was a place to fail, and on two calls
in a row it did - Rick Wong's Tailscale signup with a work email landed on a paid trial, and Roland
Illyes picked "Linux" when adding his Windows laptop, so it never joined and the icon said "not
available on the network".

**How it is made:**

| Piece | Where | What it is |
|---|---|---|
| The page | on the machine, `lh-browser.service` | noVNC + websockify on `127.0.0.1:6080`, showing the same x11vnc screen RDP shows |
| The road | on the machine, `cloudflared.service` | an OUTBOUND tunnel to Cloudflare - no port is opened, ufw is untouched |
| The lock | Cloudflare Access | email + one-time code; only the emails on that machine's list get a code |
| The address | `https://<client-id>.<MACHINE_LINK_DOMAIN>` | a domain bought for this alone - NOT knowaguy.com.au |

One command does all of it, from the laptop, with Tailscale on:

```
node scripts/machine-browser-link.js <Client-ID> --plan      # what it would do, touches nothing
node scripts/machine-browser-link.js <Client-ID> --install   # Cloudflare side + the machine + Machine Link on their row
node scripts/machine-browser-link.js <Client-ID> --add=someone@example.com   # allow one more person
node scripts/machine-browser-link.js <Client-ID> --remove    # the client has left
```

It needs `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `MACHINE_LINK_DOMAIN` in `.env.local`
on the laptop (the header of the script lists the token's permissions). The server never talks to
Cloudflare - it only reads the **Machine Link** field the script writes.

**When a client leaves (since 12 Dec 2026):** offboarding puts the `--remove` command, with their
Client ID, at the top of the by-hand list in its plan and its email to Guy - the server cannot run
it. `--remove` takes the address, the sign-in page and the tunnel away, then signs out everyone who
was allowed in only by that link and gives back their place in the 50 free ones. The coach, and
anyone still on another machine's list, is left alone. A release Cloudflare refuses is printed
with "remove them by hand: Cloudflare Zero Trust > Users" and does not stop the rest.

**Who can open a machine:** the client's `Client Email Address`, their coach, and anyone in
`Machine Link Emails` on their row. The code is EMAILED, so a work inbox that swallows it (Rick's
Proofpoint) locks the client out - add their personal address with `--add`.

⚠ **Before telling a client about their link, check the address they will type is on the list.**
The client's page says "use the one my emails arrive at" - and that is not always the address on
their row. Matthew Bulat's row holds his Workspace address while every email goes to his Gmail
(found 30 Sep 2026). `--plan` prints the allowed list; `--add=` fixes it.

**Where the client finds the link:** the My Wingguy page ("Open my Linked Helper machine"), a
shortcut the extension updater puts on their desktop (and it removes the old Remote Desktop icon),
or by asking their Claude (`wingguy_open_machine`; `wingguy_learn` hands a client with a link their
link too, for the machine topic and for "open my machine / VPS / server").

**The client's pages:** knowaguy.com.au/open-your-machine (six steps with pictures, the client
needs nobody) and knowaguy.com.au/your-campaign (the one campaign, and the sitting with Guy).

**Getting a file onto the machine from a share link (built 30 Sep 2026).** For the few clients
moving off a copy of Linked Helper on their own computer: they put their export in OneDrive, Google
Drive or Dropbox, share it so anyone with the link can view, and tell their Claude "put this file on
my machine" with the link (`wingguy_send_file_to_machine`; with no link it reports what happened to
the last one). The server stores the LINK, never the file (`services/machineFileStore.js`, one row
per client, collected within 60 minutes or it lapses). The machine's clipboard agent
(`lh-clipboard.py`) fetches it into `~/Downloads`, keeps only a `.lhd2` or a CSV judged by its
contents, and never runs anything; `lh-first-run.py` then finds it there. Any other host is refused.
Proven: the whole chain on Roland's machine with a link that was refused as a web page. NOT proven:
a real export fetched from a real share link. ⚠ A machine with an older `lh-clipboard.py` never
collects - the link sits "waiting". This is a short-term tool: a new client starts on a clean
machine with nothing to bring across.

**Health:** a machine with the web link reports `web link ok` / `web link DOWN` at the end of
Machine Status. Machines without one say nothing.

**Proof is the same field:** `Machine Icon Proven` = the day the CLIENT opened it themselves. Guy
opening it proves the plumbing, not that the client can get in.

⚠ Copy and paste into the machine: the page has a "Paste from my computer" button (unproven as of
29 Sep), and `wingguy_send_to_machine` works exactly as before.
⚠ An existing machine needs the current `lh-watchdog.py` copied on to report web link health -
`--install` does not replace it. As at 30 Sep 2026 Guy's own machine still has the old one.
⚠ An older build may have `password=ask` in xrdp.ini, and `lh-browser-access.sh` then refuses ("no
screen password in xrdp.ini") - Sam Noble's did. Put the machine's own screen password in, after
proving it matches `~lh/.vnc/passwd`. There is no checked-in "bring an existing machine up to date"
script yet; it is owed.

⚠ Auth keys expire (90 days max), which is why none is kept on file - `scripts/tailscale-auth-key.js`
mints a one-hour, single-use key per build (above). A key made by hand in the admin page should be
**revoked after use** - keys only add machines, and revoking does not disconnect machines already
joined.

★ **Splashtop is being dropped** - no Linux build via team deployment (checked live: Windows and Mac
only), and Tailscale + RDP does the same job for free on both platforms.

### ⚠ Gotchas found on the FIRST real build (Guy's Sydney VPS, 1 Sep 2026)

All four are now fixed in the setup script - they are recorded here because each cost real time and
would otherwise be re-discovered per client.

1. **★ Ubuntu 24.04 kills Linked Helper on launch.** 24.04 restricts unprivileged user namespaces,
   which Electron needs for its sandbox. LH dies instantly showing only `'disconnect' fired`; the
   real evidence is `traps: linked-helper ... trap int3` plus an apparmor `userns_create` line in
   `journalctl`. Fix: `kernel.apparmor_restrict_unprivileged_userns=0` (persisted in
   `/etc/sysctl.d/60-linked-helper.conf`). **Without this the whole thing looks broken for no
   visible reason.**
2. **The VPS image ships with no swap at all**, so any memory spike would OOM-kill LH outright
   rather than merely slow down. Script now adds a 4 GB swapfile with `swappiness=10`.
3. **No browser installed**, so LH throws "Failed to execute default Web Browser" whenever it tries
   to open a link (help, verification). Script now installs Firefox.
4. **The script installed XFCE/lightdm but configured gdm3** - a half-applied edit. Everything
   downstream (autologin, x11vnc) silently did nothing. Now consistently lightdm + XFCE.

Two more from the first CLIENT build (Julian Davis, Binary Lane, Ubuntu 26.04, 9 Sep 2026), both
now fixed in the script:

5. **`install -d` on `~/.config/autostart` left `.config` itself owned by root**, so Linked Helper
   died on login with "Failed to get 'userData' path" and XFCE came up with no window manager or
   panel. The script now creates `.config` first as the LH user and finishes with a `chown -R` of
   the whole home directory. Hand fix on a built machine: `chown -R lh:lh /home/lh`, restart lightdm.
6. **Binary Lane ships `/etc/ssh/sshd_config.d/10-binarylane.conf` with `PasswordAuthentication
   yes`**, and sshd keeps the FIRST value it reads, so a `99-*` override does nothing. The script
   now writes `00-keys-only.conf` (sorts before theirs), only when root already has a key, and
   checks `sshd -t` before reloading. Verify from outside: password SSH refused, key SSH accepted.

(History, OVH only - Guy's own first build. Binary Lane takes the SSH key at purchase and has no
such gate.) OVH's default install expires the `ubuntu` password immediately and demands an
interactive change, which blocks all automation; the way round was rebuilding via the API with
`doNotSendPassword:true` and the SSH key in the payload.

⚠ **STATUS: PROVEN.** First build 1 Sep 2026 (Guy's machine): unattended reboot -> autologin -> LH
starts -> screen reachable over RDP -> 1.2 GB data import -> instance runs clean. First client build
9 Sep (Julian Davis, Binary Lane). Five machines on it by 19 Sep 2026 - Guy, Roland, Rick, Sam,
Julian - all with the watchdog reporting, the nightly backup and the daily backup watcher.

**Official sizing (LH requirements page, checked 29 Aug 2026):** one account needs 2.5 GB free
RAM, 0.5-1 "real core" (their definition: **2 VPS vCores = 1 real core**), 4 GB disk, SSD. So the
Binary Lane 2 vCPU / 4 GB / 60 GB plan meets the single-account spec; go up a tier only if it
strains. Also per that page: **"Gnome GUI is mandatory"**
on Linux (KDE/LXDE/XFCE not officially supported) - the setup script installs GNOME for that
reason, with Wayland disabled (x11vnc/xdotool need X11) - and **ARM processors are not supported**
on Windows/Linux (irrelevant for x86 VPSes; it is why LH cannot run on Guy's ARM Surface).

⚠ **Linked Helper's own caveat, stated on their downloads page:** Ubuntu is supported (18.04+, GUI
required) but "we do not recommend using Ubuntu because of the unstable graphical interface" -
aimed mostly at multi-account setups (they push Windows Server there). We run one account per
machine, the easy case; the dogfood fortnight is what settles whether their caveat bites.

---

## Gotchas

- **Never Sign Out of a remote session.** Close the window. Signing out kills the campaigns.
- (Windows method, retired) **Never write the version-numbered path into anything permanent.** Always `Update.exe`.
- **A dedicated machine is a requirement, not a preference.** Auto sign-in means the machine boots
  to an unlocked desktop. Fine for a box that does nothing else; not fine for a personal laptop, and
  usually forbidden on a work-issued one.
- **Delete any diagnostic files afterwards.** The process command line contains the client's Linked
  Helper login as an encrypted blob. Anything you dump to the Desktop while working, remove.
- **A restart or a new machine may trigger a LinkedIn verification prompt.** Handle it while the
  client is still with you, not afterwards.

---

## RETIRED - the Windows laptop method (August 2026) - do not build this

Kept for the record only. Every client's machine is the Ubuntu VPS above; nothing below is to be
built, and its terms (netplwiz, powercfg, the keepalive task, Chrome Remote Desktop, RustDesk, a
spare laptop or mini PC, Guy's Acer) are on the retired list in `content/retired-terms.json`. What
survives from this work is the mechanism: Linked Helper's DevTools channel to press "Start campaigns
runner" (Part 3a) and the window-title health string (Part 3b), both ported into `lh-watchdog.py`.

What was proven, at the time:

- **Proven on real hardware (Guy's Acer, 26 Aug 2026):** the launch command, the version-proof
  path via `Update.exe`, "Restart after updates" already ticked by default, the fact that nothing
  reopens by itself after a restart, and that the command starts **both** the Launcher and the
  instance - so the hourly update check keeps running rather than being bypassed.
- **Proven 28 Aug 2026:** the campaigns runner can be started with no mouse, via Linked Helper's
  own control channel (Part 3a), and a machine's full health reads out of its window title (Part 3b).
  Watched live: `Idle` -> `CLICKED <BUTTON>` -> `Running campaigns...`.
- **Written but NOT yet tested end to end:** the two scheduled tasks in Part 4, and the nightly
  backup cycle. Both are assembly of proven parts now, but neither has run unattended.

---

### Before you start - does this client qualify?

- **A dedicated machine.** Nothing personal on it, used only for Linked Helper. Auto sign-in and
  standing remote access are both reasonable on a dedicated box and are not reasonable on
  someone's everyday laptop.
- **It stays plugged in and on the internet.** None of this helps a laptop that goes home at
  five o'clock. If theirs does, they belong on a hosted machine instead.
- **Windows 10 or 11.**
- **They have agreed, in writing, to two things:** you having remote access, and the LinkedIn
  account risk staying theirs. Linked Helper's own words, on their proxy page: "LinkedIn does not
  endorse when you manage someone else's account, no matter with or without automation tools."
  That sentence belongs in the agreement, not in a footnote.

If they do not have a spare machine, a small mini PC is roughly $400 once - about four months of
the hosted tier. Tell them that; the ones who buy the mini PC would have resented a subscription.

---

### Part 1 - Windows, so the machine comes back by itself

**1. Sign in automatically after a restart.**

Run `netplwiz`, untick "Users must enter a user name and password to use this computer", enter the
password twice.

If that tickbox is missing (common on Windows 11 with a Microsoft account), run this in an
Administrator PowerShell, then run `netplwiz` again:

```powershell
Set-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device" `
  -Name DevicePasswordLessBuildVersion -Value 0
```

**2. Never sleep on mains.**

```powershell
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
powercfg /change monitor-timeout-ac 20
```

**3. Closing the lid does nothing** (laptops only).

Control Panel - Power Options - "Choose what closing the lid does" - Plugged in: **Do nothing**.

**4. Windows restarts happen at a civilised hour.**

Settings - Windows Update - Advanced options - Active hours. Set them so any forced restart lands
around 3am, when Parts 1 and 4 will bring everything back before the client wakes up.

---

### Part 2 - Find this client's account ID

Different for every client. With Linked Helper running and the instance open, run this on their
machine:

```powershell
Get-CimInstance Win32_Process -Filter "Name='linked-helper.exe'" |
  ForEach-Object { if ($_.CommandLine -match '--start-account-id=(\d+)') { "Account ID: $($Matches[1])" } } |
  Select-Object -First 1
```

Write the number down. Guy's is `16045`. It goes on the client record - it is not a secret and it
is a nuisance to re-derive.

---

### Part 3 - The command that starts everything

This is the whole trick. The "Open and run campaigns" button in the Launcher is not magic - it
runs a command, and Linked Helper hands us that command in its own process arguments. Windows can
run the same thing without a human.

```
"%LOCALAPPDATA%\linked-helper\Update.exe" --processStart linked-helper.exe --process-start-args "--start-account-id=NNNNN"
```

**Always go through `Update.exe`.** The direct path to the app contains its version number
(`app-2.130.25`), which changes every time Linked Helper updates itself - a command written that
way works today and silently breaks in a month. `Update.exe` always points at the current version.

#### The runner does NOT start with the account - and here is how we start it

The command above opens the Launcher and the instance, but the instance comes up with
`--app-start-running-campaigns=false` and the runner stopped. `--start-account-id` is the equivalent
of the Launcher's plain **"Open"**, not **"Open and run campaigns"**, and appending
`--app-start-running-campaigns=true` makes no difference - the Launcher ignores it.

This is deliberate on Linked Helper's part, not an oversight. Their code takes a
`shouldStartRunningCampaigns` flag which **defaults to false** unless the caller explicitly asks for
it, and only the two menu items ("Open" / "Open and run campaigns") ever set it. There is no
command-line route. Do not go looking for a flag; there isn't one.

**So something has to press the button - see Part 3a. That is solved.**

---

### Part 3a - Pressing the campaigns runner button (PROVEN 28 Aug 2026)

Windows' own accessibility route is a dead end: Linked Helper's windows are visible to it but their
contents are not - a probe returns the two window names and zero buttons.

The way in is that **Linked Helper already runs with Chrome's control channel open**. Its instance
carries `--remote-debugging-port=0` ("pick any free port"), listening on 127.0.0.1 only. We connect
to that, find its own interface page (`type: page`, `title: "Linked Helper 2"`), and activate the
control in the page - the same thing a mouse click does, with no dependence on window position,
size, zoom or theme.

⚠ **The port changes on every launch.** Never hardcode it - discover it each run by looking at what
the `linked-helper` processes are listening on and asking each port for `/json/version`.

⚠ **Match `^start campaigns runner$` exactly.** A looser match (e.g. `campaigns runner`) also finds
the **Stop** button on a healthy machine and would switch a working client off. Matching only Start
means the script is a no-op when the runner is already going, so it is safe to run every 15 minutes
forever.

The script is `scripts/linked-helper/lh-start-runner.ps1`. It reports the state before, what it did,
and the state after, and refuses to act if the runner is already running.

Live proof on Guy's Acer, 28 Aug 2026:

```
BEFORE : IDLE      ... | 2.130.28 | Idle | LinkedIn messaging page ...
ACTION : CLICKED <BUTTON>
AFTER  : RUNNING   ... | 2.130.28 | Running campaigns... | LinkedIn messaging page ...
```

---

### Part 3b - Reading a machine's health from its window title

The instance's window title carries the whole health picture, with no accessibility and nothing that
breaks when Linked Helper redesigns a screen:

```
Guy Wilson | Linked Helper 2 Instance #16045 | 2.130.28 | Running campaigns... | LinkedIn logged in (...)
```

Four signals in one string: **which account** (`Instance #16045`), **which version**, **runner state**
(`Idle` vs `Running campaigns...`), and **whether the LinkedIn session is still alive** - that last
one catches a logged-out session, which would otherwise be completely silent.

⚠ **The last part of the title names the page Linked Helper is on, and `LinkedIn logged in` is only
one of the signed-in wordings** - the one for a page with no name of its own. Mid-task it reads
`LinkedIn "Veronica Mesce" profile page (...)`, which is just as signed in. The watchdog used to
treat everything except `LinkedIn logged in` as LOGGED OUT, so on 5 Oct 2026 Machine Status said
Guy's and Sam Noble's working machines were logged out. Fixed 6 Oct 2026. The full list, read out of
Linked Helper's own program (2.130.55):

| The title ends with | Machine Status says |
|---|---|
| `LinkedIn logged in`, `"<name>" profile page`, `"<name>" organization page`, `messaging page`, `settings page`, `loading profile page...`, `loading messaging page...` (and the same under `SalesNavigator`) | `LinkedIn ok` |
| `LinkedIn login page`, `signup page`, `authwall page`, `home page` | `LinkedIn LOGGED OUT` |
| `LinkedIn restricted account page` | `LinkedIn RESTRICTED` |
| `LinkedIn checkpoint challenge page`, `captcha puzzle page`, `enter phone to confirm its you page`, `check add phone page`, `check manage account` | `LinkedIn CHALLENGE` - LinkedIn wants a person |
| anything else (`Loading...`, `Navigating...`, `LinkedIn logging in...`, a wording from a later version) | `LinkedIn unknown` - never guessed into LOGGED OUT |

The reader is `linkedin_state()` in `lh-watchdog.py`, with a copy in `lh-first-run.py`;
`python tests/lh-linkedin-state.test.py` checks every wording and that the two copies agree.

```powershell
$t=(Get-Process linked-helper | Where-Object {$_.MainWindowTitle -like '*Instance*'}).MainWindowTitle
$id=if($t -match 'Instance #(\d+)'){$Matches[1]}
$st=if($t -match 'Running campaigns'){'RUNNING'}elseif($t -match '\| Idle \|'){'IDLE'}else{'UNKNOWN'}
$li=if($t -match '\| LinkedIn (logged in|".*" (profile|organization) page|(loading )?messaging page|settings page|loading profile page)'){'ok'}elseif($t -match '\| LinkedIn (login|signup|authwall|home) page'){'LOGGED OUT'}else{'unknown'}
"account=$id runner=$st linkedin=$li"
```

This is what each machine should report in every 15 minutes. **Detection matters more than the
fix:** the failure that hurt (Roland's ten weeks, Luke's lapsed trial) was never "a machine needed a
click", it was "nobody noticed". Even if the presser ever breaks, a reporting machine turns a silent
death into an email.

⚠ Not yet confirmed: whether the title stays on `Running campaigns...` when the runner is on but the
campaigns are sleeping (outside working hours, daily limit reached, empty queue). It held over
several minutes on 28 Aug. If it does drift, read `Idle` as "possibly fine" rather than "broken".

---

### Part 4 - Make Windows do it

⚠ **Not yet tested end to end. Prove this on the Acer first.** The watchdog below must be
upgraded to check the **runner** (Part 3b) and not merely that the process exists - a Linked Helper
sitting open with the runner off looks perfectly healthy to a process check.

Two jobs in one: run at sign-in, and check every fifteen minutes that it is still alive. The second
half is what covers crashes rather than just restarts - worst case, fifteen minutes of downtime.

Run in PowerShell **on the client machine, as the user Linked Helper runs under**, after setting
`$id`:

```powershell
$id = '16045'   # <-- this client's account ID from Part 2

$script = @"
`$id = '$id'
`$running = Get-CimInstance Win32_Process -Filter "Name='linked-helper.exe'" |
  Where-Object { `$_.CommandLine -like "*--app-id=`$id*" -and `$_.CommandLine -notlike '*--type=*' }
if (-not `$running) {
  Start-Process "`$env:LOCALAPPDATA\linked-helper\Update.exe" ``
    -ArgumentList "--processStart linked-helper.exe --process-start-args ```"--start-account-id=`$id```""
}
"@

$path = "$env:LOCALAPPDATA\linked-helper\lh-keepalive.ps1"
Set-Content -Path $path -Value $script -Encoding UTF8

$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$path`""
$atLogon = New-ScheduledTaskTrigger -AtLogOn
$every15 = New-ScheduledTaskTrigger -Once -At (Get-Date).Date.AddMinutes(2) `
  -RepetitionInterval (New-TimeSpan -Minutes 15) -RepetitionDuration (New-TimeSpan -Days 3650)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive

Register-ScheduledTask -TaskName 'Linked Helper keepalive' -Action $action `
  -Trigger $atLogon, $every15 -Principal $principal -Force
```

`LogonType Interactive` matters - Linked Helper is a desktop app and needs a real signed-in desktop
to appear on. A task set to "run whether user is logged on or not" will start the process where
nobody can see it and campaigns will not run.

To check it later: `Get-ScheduledTask 'Linked Helper keepalive' | Get-ScheduledTaskInfo`

---

### Part 5 - Linked Helper's own settings

- **Launcher - Check and install updates - "Restart after updates": ticked.** It was already ticked
  by default on Guy's install, but confirm per machine. Without it the app sits on a notification
  nobody sees, running a version LinkedIn has already broken. Linked Helper patch within hours of a
  LinkedIn change, but only an updated, restarted app gets the fix.
- **Open the account with "Open and run campaigns", never plain "Open".** Plain "Open" starts the
  instance with the campaigns runner stopped.

---

### Part 6 - Remote access

- **Chrome Remote Desktop** is the pragmatic pick - free, works unattended, fine on a dedicated box.
  **RustDesk** if you would rather not involve a Google account.
- **Not TeamViewer or AnyDesk.** Their free tiers are personal-use only and will start blocking a
  commercial-looking pattern, which this is.
- **The access PIN goes in your password manager. Never on the client record.** A remote-access PIN
  in the Clients base is a plaintext key to a machine, sitting somewhere routinely read by
  automation.
- On the client record (master `Clients` table, rolled out via `scripts/ensure-client-fields.js` -
  see `MASTER_FIELDS`, and read the field-rollout memory first), three plain facts:
  - **Remote Access Method** - None / Chrome Remote Desktop / RustDesk / Hosted
  - **Remote Access Notes** - which machine, LH account ID, who owns it
  - **Remote Access Consent Date**

---

### Part 7 - Prove it before you leave

1. Restart the machine. Walk away for five minutes. Come back: campaigns running, nothing clicked.
2. Close the remote session by **closing the window - never Sign Out.** Signing out shuts Linked
   Helper down and stops the campaigns. Say this out loud to the client too.
3. An hour later, check the numbers moved. Some remote-desktop setups let a disconnected session go
   idle; this is the check that catches it.

---

### Part 8 - How to check on it afterwards

**Do not remote in to see whether it is running.** Look at whether new leads are arriving in their
Airtable - that answers it for every client at once, in seconds, and it is the same live probe used
before any follow-up call.

Remote in when the data says it has stopped, or when you actually want to change a campaign.

**Check the version number occasionally.** The command starts the Launcher, so updates should apply
normally - confirmed as far as "the Launcher is running", not as far as "an update has been watched
landing". Guy's Acer was on **2.130.25 on 26 Aug 2026**. If a machine has not moved off its version
after a month, updates are not applying and it needs looking at - the failure would be silent, and a
machine running a version LinkedIn has already broken looks perfectly alive while doing nothing.

Note also that Linked Helper's Launcher can start an account on a machine other than the one you are
sitting at - "Open on remote machine and run campaigns" - so routine campaign work may not need a
remote desktop session at all. Not yet tested; worth ten minutes.

## My own connections - the connections no campaign sent (Guy's machine only, since 23 Nov 2026)

What it does: every night just after midnight the machine reads the top of the client's LinkedIn
"My Connections" list, and anyone who connected on or after the switch-on date and is in no
campaign is visited and sent to Wingguy - at most 8 a night, the rest on later nights. No invite and
no message is ever sent. In Wingguy they carry the campaign "My own connections".

**It is OFF unless the machine config says otherwise.** Only Guy's own machine has it. Do not switch
it on for a client without Guy saying so.

- Script: `scripts/linked-helper/lh-own-connections.py` (its header has the full why and what was
  proven). Recipes: `campaigns/05-my-connections-holding.json` (collect only, stays paused) and
  `campaigns/06-my-own-connections.json` (visit, then webhook, 00:30-02:15 - after the 00:05 read, so a
  queue left from the night before can never keep the runner busy and make the read give up; about 16
  visits fit, so keep `OWN_CONNECTIONS_MAX` under that. A machine built before 29 Nov 2026 has the old
  00:00 start: `lh-campaigns.py hours <id> 00:30-02:15 --action-type VisitAndExtract` and
  `... 00:30-02:25 --action-type SendPersonToWebhook`).
- Switch on: copy the script and the two recipes to `/usr/local/share/linked-helper/campaigns/`,
  add `OWN_CONNECTIONS_SINCE=<YYYY-MM-DD>` (and optionally `OWN_CONNECTIONS_MAX=8`) to
  `/etc/linked-helper-machine.conf`, and add `/etc/cron.d/lh-own-connections`:
  `5 0 * * *` the script, and `*/20 * * * *` the script with `--recover`. The script builds both
  campaigns itself on its first run.
- **In the same install, switch on `lh-visit-retry.py`** (the section "A failed profile visit gets
  another go", below) - a visit that fails is otherwise never tried again and nobody is told.
- Look before it acts: `lh-own-connections.py --dry-run` lists who would go tonight and touches nothing.
- Log: `/var/log/lh-own-connections.log`. State: `/var/lib/lh-own-connections.json`.
- **The Stop press finds the button even when it is out of sight (5 Dec 2026).** On David Gould's
  first run the Linked Helper window was on a campaign's page, where the "Stop campaigns runner"
  button is in the page but hidden; the script only pressed visible buttons, every press said
  `NOT FOUND`, and the read ran on past its 20 minutes, keeping the runner from his real campaign.
  It now presses the hidden one when there is no visible one, and logs `CLICKED (out of sight)`.
  The watchdog's Start press has the same visible-only rule and was left alone - it has worked
  fleet-wide; change it only if a machine is seen stuck idle with `NOT FOUND` in its journal.
- During the read (about three minutes) it holds the other running campaigns and then stops and
  restarts the campaigns runner - pausing a campaign does not stop a collect in flight. The list of
  what it paused is on disk first (`/var/lib/lh-own-connections-hold.json`), the restore runs even
  when the read fails, and `--recover` puts things back if a run died half-way.
- Linked Helper pauses "My own connections" by itself once its queue is empty. That is normal; the
  script switches it back on when it adds people.
- Server side: a lead that already has a campaign keeps it when this one sends the same person
  (`services/leadCampaign.js` `keepRealCampaign`).
- **Connected dates for people a campaign already holds (since 25 Nov 2026).** The pick above skips
  anyone in a campaign's history, to save the profile visit. But a person a visit-only campaign
  found, who connected some other way later, is a lead that says "Not connected" for ever - 787 of
  Guy's had built up. So the same nightly run ends by reporting those skipped people's profile
  address and connected date to the server (`POST <REPORT_URL>/connected-dates`, the machine's own
  secret), and the server fills Date Connected on the matching lead ONLY where it is blank - exact
  LinkedIn address, never a name, never over an existing date, never touching the campaign
  (`services/connectedDateFill.js`). No profile visit and no webhook send, so it costs no daily
  actions; it touches nothing in Linked Helper and runs after the machine is back as it was. It
  needs `REPORT_URL` and `REPORT_SECRET` in the machine config (every machine has them) and the
  client in `OWN_CONNECTIONS_ARRIVE` in `services/leadCampaign.js` - add the client there on the day
  the collection is switched on for them, or the server answers "off" and fills nothing.
  `lh-own-connections.py --dates-only` runs just this step; with `--dry-run` it only counts.
  The log line starts `dates:`. It comes with the script: a client machine gets it with the collection.
- **Fill-ins: a contact made into a lead gets its profile overnight (since 27 Nov 2026).** In the
  portal, "Make this contact a lead" creates a LIGHT lead - a name and a profile address, no About
  section, no job history, no score. A campaign lead is RICH because Linked Helper opened the
  profile. So the server keeps a note of each promoted contact that has a LinkedIn address
  (`services/leadFillIns.js`, table `lead_fill_ins`), and the same nightly run collects the notes
  (`GET <REPORT_URL>/fill-ins`), adds those people to "My own connections" AHEAD of its own picks and
  inside the same `OWN_CONNECTIONS_MAX`, then confirms (`POST <REPORT_URL>/fill-ins`). Linked Helper
  visits and sends them through the usual webhook; the server queues a never-profiled lead for
  scoring when its first profile arrives (`services/leadService.js` `neverProfiledWantsScoring`).
  The note is kept for every client, but handed only to a machine whose client is in
  `OWN_CONNECTIONS_ARRIVE` - so switching a machine on later clears that client's backlog, the cap
  a night. The lead then carries the campaign "My own connections". The log line starts `fill-ins:`.
  A machine gets this with the script: one with an older copy simply never asks.
  NOT filled in: a lead with no LinkedIn address, and any client without a machine we manage -
  those stay light until /wg is opened on them (the extension reads the About section and scores).
- Not on a cloud Linked Helper account: the script reads the machine's database, which is empty there.

## A failed profile visit gets another go (Guy's + Roland's machines, since 29 Nov 2026)

**It goes on WITH the feature (Guy, 29 Nov 2026).** Any machine that gets "My own connections" or
"Connections from your searches" gets this script in the same install - never the feature without it.
On a machine with neither campaign it has nothing to do, so it is not installed there.

What it does: when Linked Helper fails to open someone's profile in "My own connections" or
"Connections from your searches", the person is put back in the queue half an hour later and tried
again. After three failures the machine stops and Guy is emailed their name. Every person either
reaches Wingguy with their profile, or Guy is told who did not.

Why: on the night of 28-29 Nov 2026, 8 of 13 visits on Guy's machine failed with error 650030
("Cannot navigate to profile - failed to extract person data from top card"), Linked Helper stopped
the step for four hours after four in a row, and nothing said so. The same 8 people all worked the
next evening with nothing changed. What Linked Helper's log showed:

- It reaches a profile by SEARCHING for the person (the Connections page search box for a
  connection, LinkedIn's own search bar for anyone else) and clicking through. That works.
- For stretches of about 20 minutes it could not type into either box, fell back to opening the
  profile's link directly, and after a direct load it cannot read the page (17 direct loads, 16
  failures). That fallback is Linked Helper's fault to fix - ticket 511859.
- It is NOT the size of the machine: it was nearly idle when visits failed, and Roland's machine
  (same size, same Linked Helper 2.140.18) did 62 of 62 in the same days. Do not buy bigger machines
  for this.
- What starts a bad stretch is NOT known. Three for three, the stretches of 29 Nov followed the
  other campaigns' hourly "Filter contacts out of my network" reload of the Connections page - but
  the same reload on the evening of 29 Nov was followed by clean visits. Unproven.

How it works:

- Script: `scripts/linked-helper/lh-visit-retry.py` (its header has the full account). One run every
  5 minutes; every step is quick.
- Another go: 30 minutes after a 650030 failure, by Linked Helper's own Retry, for that person only.
  Later the same night if the campaign's hours allow, otherwise the next night.
- A bad stretch: when a step's last two visits both failed, the step is held until 30 minutes after
  the newer one. This also replaces Linked Helper's own four-hour "TooManyErrors" stop.
- Three misses: `POST <REPORT_URL>/visit-misses` -> `services/lhVisitMisses.js` emails Guy the
  names, once. Nothing is stored on the server.
- Tries are counted from Linked Helper's own record (it keeps every attempt), so a lost state file
  gives nobody extra goes.
- UNPROVEN LIVE at 29 Nov: no visit has failed since it went on, so putting one named person back and
  the half-hour hold have only been dry-run. At the first real failure read `/var/log/lh-visit-retry.log`
  and check the line "queue X -> Y" grew by exactly the number retried.
- To switch a machine on: copy the script to `/usr/local/share/linked-helper/campaigns/`, add `VISIT_RETRY=on` to
  `/etc/linked-helper-machine.conf`, and add `/etc/cron.d/lh-visit-retry`:
  `*/5 * * * * root python3 /usr/local/share/linked-helper/campaigns/lh-visit-retry.py >> /var/log/lh-visit-retry.log 2>&1`
- Look before it acts: `lh-visit-retry.py --dry-run` says what it would do and touches nothing (it
  answers even where `VISIT_RETRY` is not set).
- Log: `/var/log/lh-visit-retry.log`. State: `/var/lib/lh-visit-retry.json`.
- Tests: `python tests/lh-visit-retry.test.py`, `node tests/lh-visit-misses.test.js`.
- Reading which way Linked Helper reached a profile: its log is
  `~lh/.config/linked-helper/Partitions/linked-helper-account-<id>-main/log.*.txt` (older ones are
  zlib, `.z`; times are UTC). `navigate to profile via all my connections` / `via search input` /
  `by clicking profile link` completed = it clicked through. `load url https://www.linkedin.com/in/...`
  inside a visit = the direct-link fallback.
