// services/onboardingPreflight.js
// The onboarding journey preflight as a SERVICE - read-only, any client, live probes.
//
// This is the body of scripts/wingguy-onboarding-preflight.js lifted out so two callers share
// one truth: the script (prints it) and the client board's per-card "Check live" button
// (routes/clientBoardRoutes.js). Verdicts are DERIVED from the live system every time - the
// record, the rules store, the transcript store, the calendar seam and env - never from a stored
// checklist, because a stored ledger drifts and the live system cannot.
//
// Journey = docs/wingguy-onboarding-checklist.md steps 0-16. The NUMBERS are names, not the order:
// since 6 Oct 2026 the running order is the eight stops (content/client-journey.json and the
// checklist's "THE ORDER OF PLAY") - Reconnect (steps 15 and 16) comes second, in sessions one and
// two. Each step's evidence says which session it now belongs to where that moved.
// (Steps 0-14 were renumbered 2026-09-06.) MANUAL steps
// cannot be probed from here - their proof lives on the client's screen - so they come back as
// reminders and never as 'done'. Returns:
//   { clientId, clientName, steps: [{ n, name, verdict: 'done'|'owed'|'manual'|'unknown', evidence }],
//     warnings: [string] }

const cs = require('./clientService');
const extensionDist = require('./extensionDistStore');
const { anthropicLane } = require('../config/anthropicClient');

const present = (v) => Boolean(v && String(v).trim());
const short = (v, n = 12) => (present(v) ? `${String(v).slice(0, n)}…` : '(blank)');

// A machine that has not checked in for this long has stopped collecting updates - same line the
// fleet view (scripts/extension-fleet.js) draws, so the two never disagree about STALE.
const CHECKIN_STALE_MS = 3 * 24 * 3600 * 1000;
const ageLabel = (ts) => {
  const mins = Math.floor((Date.now() - new Date(ts).getTime()) / 60000);
  if (mins < 90) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
};

async function runPreflight(clientId) {
  const client = await cs.getClientById(clientId);
  if (!client) {
    const err = new Error(`no client with Client ID = ${clientId}`);
    err.code = 'NOT_FOUND';
    throw err;
  }

  const steps = [];
  const warnings = [];
  const step = (n, name, verdict, evidence) => steps.push({ n, name, verdict, evidence });
  const DONE = 'done';
  const OWED = 'owed';
  const MANUAL = 'manual';
  const UNKNOWN = 'unknown'; // this run could not reach the evidence - never reported as owed

  // ---- STEP 0: what the join page left behind ---------------------------------
  try {
    const problems = [];
    if (client.status !== 'Active') problems.push(`status=${client.status}`);
    if (!present(client.portalToken)) problems.push('no Portal Token');
    if (!present(client.airtableBaseId)) problems.push('no leads base');
    if (!present(client.timezone)) problems.push('no timezone');
    let roundTrip = '';
    if (present(client.portalToken)) {
      const back = await cs.getClientByPortalToken(client.portalToken);
      const ok = back && back.clientId === clientId;
      roundTrip = ok ? 'token round-trips' : 'TOKEN RESOLVES WRONG';
      if (!ok) problems.push(`portal token resolves to ${back ? back.clientId : 'nothing'}`);
    }
    const tz = `tz ${client.timezone || '(blank)'}`;
    step(0, 'record ready', problems.length ? OWED : DONE,
      problems.length ? `${problems.join(' · ')} · ${tz}`
        : `Active · ${roundTrip} · base ${client.airtableBaseId} · ${tz}`);
  } catch (e) { step(0, 'record ready', OWED, `probe failed: ${e.message}`); }

  // ---- STEP 1: connector + "Wingguy first" in their Claude ----------------------
  // Proved, not ticked (Guy, 9 Nov 2026: "make it unavoidable"). The "Wingguy first" check is a NEW
  // chat in the client's own Claude typing the canary phrase (content/wingguy-first.json). If their
  // Claude asks Wingguy, wingguy_learn serves the canary's topic and stamps it against this client -
  // so a stamp is proof the connector works AND their Claude goes to Wingguy for it. No stamp =
  // OWED, and the step names exactly what to do. It cannot see the Instructions box itself (nothing
  // on our side can), so the step text still names the paste.
  const connectorUrl = `https://pb-webhook-server.onrender.com/mcp2/${client.portalToken || '(no token)'}`;
  try {
    const wf = require('../utils/wingguyFirst').load();
    const { load: loadPhrases, normalise } = require('../utils/clientPhrases');
    const canary = loadPhrases().phrases.find((p) => normalise(p.phrase) === normalise(wf.canary.phrase));
    const canaryTopic = String((canary && canary.topic) || '').toUpperCase();
    const serves = canaryTopic ? await require('./wingguyLearningStore').topicServes(clientId) : [];
    const hit = serves.find((s) => String(s.key || '').toUpperCase().startsWith(canaryTopic));
    step(1, 'connector + Wingguy first', hit ? DONE : OWED,
      hit ? `their Claude asked Wingguy for "${canaryTopic}" (last ${new Date(hit.last_at).toISOString().slice(0, 10)}) - connector works and Wingguy first is proven`
        : `NOT PROVEN - in THEIR Claude: connector added (${connectorUrl}), the Wingguy-first text pasted into Settings → Your Claude → Instructions, then a NEW chat typing "${wf.canary.phrase}" - first line must read "${wf.canary.first_line}". This line turns DONE by itself once Wingguy answers it.`);
  } catch (e) {
    step(1, 'connector + Wingguy first', OWED, `probe failed: ${e.message} · their URL = ${connectorUrl}`);
  }

  // ---- STEP 2: calendar + mailbox WIRING (the record, not the seam) ------------
  let calInfo = null;
  try {
    const cal = require('./wingguyCalendar');
    calInfo = await cal.getCoachCalendarInfo(clientId);
    const provider = cal.providerForInfo(calInfo);
    if (present(calInfo.calendarEmail) && present(calInfo.calendarProvider) && calInfo.calendarProvider !== 'google') {
      warnings.push(`step 2 TRAP: Calendar Email is set on a ${calInfo.calendarProvider} tenant - providerForInfo forces 'google' and the calendar reads empty. Blank the Calendar Email field.`);
    }
    const wired = provider === 'google' ? present(calInfo.calendarEmail) : present(calInfo.calendarProvider);
    step(2, 'calendar + mailbox', wired ? DONE : OWED,
      wired ? `provider=${provider} · Read IDs=${calInfo.calendarReadIds || '(default)'} · Write ID ${present(calInfo.calendarWriteId) ? 'set' : '(provider default)'}`
            : 'nothing connected - mint the hosted link (Google/Microsoft) or the zoho start link');
  } catch (e) { step(2, 'calendar + mailbox', OWED, `probe failed: ${e.message}`); }

  // ---- STEP 3: test the calendar - through the live seam, not the record -------
  try {
    const cal = require('./wingguyCalendar');
    const { listCalendars } = require('./calendarProvider');
    const info = calInfo || await cal.getCoachCalendarInfo(clientId);
    const provider = cal.providerForInfo(info);
    if (provider === 'google') {
      const connected = present(info.calendarEmail);
      step(3, 'test the calendar', connected ? DONE : OWED,
        connected ? `google service-account share to ${info.calendarEmail} - ALSO ask the client "what's on my calendar this week?" and check a PERSONAL event shows`
          : 'nothing connected');
    } else {
      const cals = await listCalendars(cal.coachForCalendar(info));
      const n = cals && cals.calendars ? cals.calendars.length : 0;
      const ok = !cals.error && n > 0;
      step(3, 'test the calendar', ok ? DONE : OWED,
        ok ? `${n} calendar(s) via the seam - now the real test: client asks "what's on my calendar this week?" and confirms a PERSONAL event shows`
           : `provider=${provider} but listCalendars ${cals.error ? `errored: ${cals.error}` : 'returned nothing'}`);
      if (ok && n === 1) {
        warnings.push('step 3: only ONE calendar came back - the classic wrong-account tell. Eyeball the list with the client before moving on.');
      }
    }
  } catch (e) { step(3, 'test the calendar', OWED, `probe failed: ${e.message}`); }

  // ---- STEP 4: meeting link + invite contact details --------------------------
  try {
    const missing = [];
    if (!present(client.bookingZoom)) missing.push('Meeting Link BLANK (invites go out with nothing to click)');
    if (!present(client.coachPhone)) missing.push('phone blank');
    if (!present(client.coachLinkedInUrl)) missing.push('LinkedIn URL blank');
    step(4, 'meeting link', missing.length && !present(client.bookingZoom) ? OWED : DONE,
      missing.length ? missing.join(' · ') : 'link set · phone + LinkedIn on the invite');
  } catch (e) { step(4, 'meeting link', OWED, `probe failed: ${e.message}`); }

  // ---- STEP 5: test the email --------------------------------------------------
  try {
    const viaUnipile = client.emailProvider === 'unipile' && present(client.unipileAccountId);
    const viaNylas = present(client.nylasGrantId);
    const connected = viaUnipile || viaNylas;
    const calendarOnly = !connected && present(client.unipileAccountId) && client.calendarProvider === 'unipile';
    step(5, 'test the email', connected ? DONE : OWED,
      connected
        ? `${viaUnipile ? `unipile account ${short(client.unipileAccountId)}` : `nylas grant ${short(client.nylasGrantId)}`} - real test is the CLIENT finding a known sender, then asking for the full text`
        : calendarOnly
          ? 'CALENDAR ONLY by choice - no mailbox connected (a full link adds mail later)'
          : 'no mailbox connected');
  } catch (e) { step(5, 'test the email', OWED, `probe failed: ${e.message}`); }

  // ---- STEP 6: their instructions - HOMEWORK since 2026-09-06 ------------------
  try {
    const store = require('./wingguyRulesStore');
    const fields = require('../config/wingguySetupFields');
    const [rules, varRows, assetRows] = [
      await store.getActiveRules({ tenantId: clientId, layer: 'client' }),
      await store.getVariables({ tenantId: clientId }),
      await store.getAssets({ tenantId: clientId }),
    ];
    const varValues = new Map(varRows.map((r) => [r.var_key, String(r.value || '').trim()]));
    const assetValues = new Map(assetRows.filter((r) => r.status !== 'retired').map((r) => [r.asset_key, String(r.url || '').trim()]));
    const essentials = [
      ...fields.VARIABLE_FIELDS.filter((f) => f.tier === 'essential').map((f) => ({ key: f.key, filled: present(varValues.get(f.key)) })),
      ...fields.ASSET_FIELDS.filter((f) => f.tier === 'essential').map((f) => ({ key: f.key, filled: present(assetValues.get(f.key)) })),
      ...fields.VOICE_FIELDS.filter((f) => f.tier === 'essential').map((f) => ({ key: f.key, filled: present(varValues.get(f.key)) })),
    ];
    const filled = essentials.filter((f) => f.filled).length;
    const ownRules = rules.length;
    const done = ownRules > 0 && filled === essentials.length;
    const detail = `${ownRules} own instruction(s) · setup-page essentials ${filled}/${essentials.length}`;
    step(6, 'instructions (hwk)', done ? DONE : OWED,
      done ? detail : `${detail}${ownRules === 0 ? ' (0 = setup page never opened: seeding fires on first open)' : ''}`);
    if (!done && essentials.length) {
      const missing = essentials.filter((f) => !f.filled).map((f) => f.key).join(', ');
      if (missing) warnings.push(`step 6 essentials still blank: ${missing}`);
    }
    if (ownRules === 0) {
      warnings.push('step 6 is HOMEWORK and has not been done - anything Wingguy drafts before it has no voice on it. Do NOT demo drafting; chase the homework instead.');
    }
  } catch (e) { step(6, 'instructions (hwk)', OWED, `probe failed: ${e.message}`); }

  // ---- STEP 7: recorder + transcript pipe --------------------------------------
  try {
    const provider = String(client.transcriptProvider || 'fathom').toLowerCase();
    const gates = [];
    const problems = [];
    if (provider === 'granola') {
      if (!present(client.granolaApiKey)) problems.push('no Granola API key');
      if (!present(client.granolaWebhookSecret)) problems.push('no webhook secret (register-granola-webhook.js prints it once)');
      gates.push(`webhook=${process.env.GRANOLA_WEBHOOK_ENABLED || 'OFF'}`, `ingest=${process.env.GRANOLA_INGEST_ENABLED || 'OFF'}`);
      if (String(process.env.GRANOLA_INGEST_ENABLED).toLowerCase() !== 'true') problems.push('GRANOLA_INGEST_ENABLED is OFF - notes queue but NEVER file');
    } else if (provider === 'fireflies') {
      if (!present(client.firefliesApiKey)) problems.push('no Fireflies API key');
      if (!present(client.firefliesWebhookSecret)) problems.push('no webhook secret');
      gates.push(`webhook=${process.env.FIREFLIES_WEBHOOK_ENABLED || 'OFF'}`, `ingest=${process.env.FIREFLIES_INGEST_ENABLED || 'OFF'}`);
    } else if (!present(client.fathomApiKey)) {
      problems.push('no Fathom API key');
    }
    const { listMeetingsForCoach } = require('./recallWebhookDb');
    const { listHeldCaptures } = require('./capturePolicyStore');
    const stored = await listMeetingsForCoach(clientId, { limit: 100 }).catch(() => []);
    const held = await listHeldCaptures(clientId, { limit: 50 }).catch(() => []);
    const stuck = held.filter((h) => present(h.last_error));
    if (stuck.length) problems.push(`${stuck.length} held capture(s) FAILING release: "${stuck[0].last_error}"`);
    const policy = present(client.captureMode) ? ` · capture=${client.captureMode}/${client.captureHoldMinutes || 0}min` : '';
    step(7, 'recorder', problems.length ? OWED : DONE,
      `${provider}${gates.length ? ` (${gates.join(' ')})` : ''} · stored=${stored.length} held=${held.length}${policy}${problems.length ? ` · ${problems.join(' · ')}` : ''}`);
    if (stored.length === 0 && !problems.length) {
      warnings.push('step 7 wiring looks right but NOTHING has ever filed - say "switching it on", never "it works", until the first real meeting lands');
    }
  } catch (e) { step(7, 'recorder', OWED, `probe failed: ${e.message}`); }

  // ---- STEP 8: dress rehearsal (manual by design) ------------------------------
  step(8, 'dress rehearsal', MANUAL, 'prove live together: offer times → book → invite arrives WITH the meeting link → cancel');

  // ---- STEP 9: ship + install the extension ------------------------------------
  // Two lanes deliver updates. The PULL UPDATER (docs/extension-updater.md) is a scheduled job on
  // the client's own machine that fetches from us and checks in every run - so a recent check-in
  // is the client's own computer reporting the version on its disk, the strongest proof there is.
  // The ONEDRIVE share is the older lane, visible only as Extension Folder Provider/Ref on the row.
  // Until 2026-09-09 only the folder fields were read, so every updater client printed as
  // "hand-delivered" the morning after their machine had updated itself. Check-ins win.
  //
  // A BYO client with no Claude key can still install (Guy, 15 Oct 2026 - the 13 Oct block only
  // stalled live calls). Step 9 is judged on the install alone; the evidence just says drafting
  // waits on step 11, because /wg checks the key before reading anything. Owner and managed-plan
  // clients never need a key.
  const KEY_WAIT = 'drafting waits on the Claude key (step 11) - /wg asks for it before reading anything';
  const keyBlocked = anthropicLane(client) === 'none-blocked';
  let extensionOnJourney = false;
  try {
    const raw = (client.rawRecord && client.rawRecord._rawJson && client.rawRecord._rawJson.fields) || {};
    const provider = raw['Extension Folder Provider'] || '';
    const ref = raw['Extension Folder Ref'] || '';
    const folder = Boolean(provider && ref);
    const checkin = await extensionDist.latestForClient(clientId);
    const stale = checkin ? (Date.now() - new Date(checkin.checked_in_at).getTime()) > CHECKIN_STALE_MS : false;
    const where = checkin ? `${checkin.version || '?'} · checked in ${ageLabel(checkin.checked_in_at)}${checkin.machine ? ` · ${checkin.machine}` : ''}` : '';
    extensionOnJourney = Boolean(client.wingguyEnabled);
    if (extensionOnJourney) {
      let verdict;
      let evidence;
      if (checkin && checkin.action === 'error') {
        verdict = OWED; evidence = `pull updater reported an ERROR on its last run (${where})${checkin.note ? ` - ${checkin.note}` : ''} - the old version keeps working, but look at the machine`;
      } else if (checkin && stale) {
        verdict = OWED; evidence = `pull updater STALE - last check-in ${ageLabel(checkin.checked_in_at)} (${checkin.version || '?'}${checkin.machine ? `, ${checkin.machine}` : ''}) - machine off or updater broken; updates are not reaching them until it checks in again`;
      } else if (checkin) {
        verdict = DONE; evidence = `pull updater · ${where} - updates itself, nothing to ship${folder ? ` (also has a ${provider} folder on file - the updater is the live lane)` : ''}`;
      } else if (folder) {
        verdict = DONE; evidence = `${provider} folder on file - ship-extension.js reaches this client (no pull-updater check-ins; fine while the folder syncs)`;
      } else {
        verdict = OWED; evidence = 'no delivery lane - install the pull updater over remote access (node scripts/extension-install-command.js <Client-ID> prints the one paste-able line), or set up a OneDrive folder; updates are hand-delivered until one of those is in place';
      }
      if (keyBlocked) evidence = `${evidence} · ${KEY_WAIT}`;
      step(9, 'ship + install', verdict, evidence);
    } else if (checkin || provider || ref) {
      step(9, 'ship + install', OWED, `${checkin ? `pull updater is checking in (${where})` : 'folder fields set'} but Wingguy Enabled is off - flip the gate or clear the delivery`);
    } else {
      step(9, 'ship + install', MANUAL, 'Wingguy Enabled is off - chat-only client, no extension on this journey');
    }
  } catch (e) {
    step(9, 'ship + install', OWED, `probe failed: ${e.message}`);
  }

  // ---- STEP 10: prove the extension works for them (manual by design) ----------
  if (extensionOnJourney) {
    step(10, 'prove extension', MANUAL,
      'on THEIR screen: Wingguy card at the shipped version → open the portal ONCE in that browser (storage is per browser) → /wg on a real profile shows the panel. Proves the install, NOT drafting.');
  }

  // ---- STEP 11: their own Claude key -------------------------------------------
  try {
    const managed = Boolean(client.managedClaudeKey);
    const hasKey = present(client.anthropicApiKey);
    const briefOn = present(client.followupBrief) && String(client.followupBrief).toLowerCase() !== 'no';
    if (briefOn && !hasKey && !managed) {
      warnings.push('step 11: Followup Brief is ON with no client key - brief/drafts are BLOCKED (never platform-billed) until their sk-ant- key is on the row.');
    }
    step(11, 'own Claude key', managed || hasKey ? DONE : OWED,
      managed ? 'managed plan - runs on the platform key by design'
        : hasKey ? `client key SET · Followup Brief=${client.followupBrief || 'off'}`
        : `BYO with no key - /wg drafting and the overnight brief are BLOCKED until sk-ant- is on the row${client.wingguyEnabled ? ' (the extension can go in first - step 9 - it just will not draft yet)' : ''} · Followup Brief=${client.followupBrief || 'off'}${briefOn ? '' : ' (correct order)'}`);
  } catch (e) { step(11, 'own Claude key', OWED, `probe failed: ${e.message}`); }

  // ---- STEP 12: demonstrate /wg on LinkedIn (manual by design) -----------------
  if (extensionOnJourney) {
    step(12, 'demonstrate /wg', MANUAL,
      'the payoff - a REAL profile they would message, /wg, and their EDIT of the draft is the lesson. Needs step 6 (voice) and step 11 (key) done first, or it is flat or blocked.');
  }

  // ---- STEP 13: the feature tour (manual by design) -----------------------------
  step(13, 'feature tour', MANUAL,
    'pick 2-3, do not tour the cabinet. Lead with people-you-have-met: a lead from a recorded call needs NO LinkedIn URL, and transcripts attach by identity. Then prep-me, the follow-up queue, history.');

  // ---- STEP 14: Linked Helper - deliberately LAST ------------------------------
  try {
    const raw14 = (client.rawRecord && client.rawRecord._rawJson && client.rawRecord._rawJson.fields) || {};
    const seriesStart = raw14['Email Series Start Date'] || '';
    // The client's own way into their machine (added 2026-09-26). Only once there IS a machine.
    const machineBuilt = present(raw14['Machine Tailscale']);
    const iconProven = raw14['Machine Icon Proven'] || '';
    // A web link (added 2026-09-29) replaces the icon for that client - same proof field, since
    // it answers the same question: has the client got into their own machine, themselves?
    const machineLink = raw14['Machine Link'] || '';
    const iconLine = !machineBuilt ? ''
      : machineLink ? (iconProven
        ? ` · web link proven ${iconProven}`
        : ` · WEB LINK NOT PROVEN - have them open ${machineLink} on their own computer (email, then the code), then set Machine Icon Proven - checklist step 14`)
      : iconProven ? ` · desktop icon proven ${iconProven}`
      : ' · NO DESKTOP ICON PROVEN - the updater places the icon itself; switch it on with the Tailscale share link and it records the proof (old updater? paste their install line) - checklist step 14';
    step(14, 'linked helper + VPS', MANUAL,
      'the CLOSING step for new clients - hookup + the connect campaign once targeting is decided and the profile says connector; trial clock starts at first campaign launch; offer the VPS, never re-pitch a no'
      + (seriesStart ? ` · email series starts ${seriesStart}` : ' · Email Series Start Date NOT SET - set it at this session')
      + iconLine);
  } catch (e) {
    step(14, 'linked helper + VPS', MANUAL, `the CLOSING step for new clients (series-date probe failed: ${e.message})`);
  }

  // ---- STEPS 15 + 16: Reconnect - SECOND on the journey since 6 Oct 2026 ----------
  // 15 = they clicked the LinkedIn link in session one. 16 = the setup conversation in session two
  // (description, samples, two yeses), which switches their list on.
  try {
    const collect = (await require('./linkedinCollect').statusByTenant())[clientId] || null;
    const connected = present(client.unipileLinkedinAccountId);
    const everConnected = connected || !!collect;
    const where = collect
      ? `history ${collect.state}: ${Number(collect.conversations || 0).toLocaleString('en-AU')} conversations, ${Number(collect.connections || 0).toLocaleString('en-AU')} connections${collect.nearLimit ? ' - NEAR THE 30,000 LIMIT (offer disconnects)' : ''}`
      : 'no history collected yet';
    step(15, 'reconnect: LinkedIn', everConnected ? DONE : OWED,
      everConnected
        ? `SESSION ONE - ${connected ? 'LinkedIn connected' : 'LinkedIn was connected (the month has ended)'} · ${where}`
        : 'SESSION ONE - not connected. Show the journey, then have them click the LinkedIn link ON the call ("get me the LinkedIn link for <client>", or the Reconnect panel on My Clients)');
    const on = String(client.reconnect || '').trim() === 'Yes';
    let described = false;
    try { described = present((await require('./conversationScore').loadProfile(clientId)).who); } catch (_) { /* store down */ }
    step(16, 'reconnect: list on', on ? DONE : OWED,
      on
        ? `SESSION TWO - Reconnect list is ON (cut-off ${client.reconnectLeadCutOff || 3})`
        : `SESSION TWO - list not on. In THEIR Claude: "set up my reconnect list" (description ${described ? 'saved' : 'not written yet'}). Needs step 15, step 11 (key), step 6 (voice) and steps 9-10 (extension) first`);
    if (everConnected && !on && collect && Number(collect.messages) > 0) {
      warnings.push('step 16: their LinkedIn history is IN and the Reconnect list is not on - this is the session-two job; they are waiting on you');
    }
  } catch (e) {
    step(15, 'reconnect: LinkedIn', OWED, `probe failed: ${e.message}`);
    step(16, 'reconnect: list on', OWED, `probe failed: ${e.message}`);
  }

  // ---- CAN'T CHECK beats OWED (7 Oct 2026) ----------------------------------------
  // Run somewhere without the database (Guy's laptop has no DATABASE_URL) the store probes come
  // back empty, and "nothing found" printed as OWED - Roland's 27 instructions read as 0 and his
  // working extension as missing. A step whose evidence this run could not reach is never OWED:
  // it says so, and so does every warning that leaned on it.
  const reach = {
    database: present(process.env.DATABASE_URL),
    unipile: present(process.env.UNIPILE_API_KEY) && present(process.env.UNIPILE_DSN),
  };
  const NEEDS = { 3: 'unipile', 6: 'database', 9: 'database', 15: 'database' }; // 16 is judged from the record (Reconnect = Yes)
  const unreachable = new Set();
  for (const s of steps) {
    if (s.verdict !== OWED) continue;
    const missing = NEEDS[s.n] && !reach[NEEDS[s.n]] ? NEEDS[s.n] : null;
    const probeFailed = /^probe failed:/.test(String(s.evidence || ''));
    if (!missing && !probeFailed) continue;
    s.verdict = UNKNOWN;
    s.evidence = missing
      ? `can't check from here - no ${missing === 'database' ? 'database' : 'Unipile'} connection on this machine. Run it on the server (a Render one-off job) for the real answer.`
      : `can't check - ${s.evidence}`;
    unreachable.add(s.n);
  }
  // Step 7 can be DONE on the record alone, but its filed count comes from the store.
  const s7 = steps.find((x) => x.n === 7);
  if (!reach.database && s7 && s7.verdict === DONE) { s7.evidence += ' (filed count not checkable here - no database)'; unreachable.add(7); }
  const kept = warnings.filter((w) => { const m = /^step (\d+)/i.exec(w); return !(m && unreachable.has(Number(m[1]))); });
  if (unreachable.size) {
    kept.unshift(`steps ${[...unreachable].join(', ')} could NOT be fully checked from here (no ${reach.database ? 'Unipile' : 'database'} connection) - read them as unknown, never as missing. Run it on the server for the real answer.`);
  }

  return { clientId, clientName: client.clientName, steps, warnings: kept };
}

module.exports = { runPreflight };
