/**
 * Linked Helper machine self-registration - the server end of the watchdog's status report.
 *
 * Every Linked Helper machine (scripts/linked-helper/setup-ubuntu-vps.sh) runs lh-watchdog.py
 * every five minutes. When the machine's /etc/linked-helper-machine.conf carries REPORT_URL and
 * REPORT_SECRET, the watchdog POSTs a small JSON status here at the end of each cycle. This
 * route verifies the secret and writes what the machine just said about itself onto the
 * client's row in the master Clients table, so the record fills itself in and stays true:
 *
 *   LH Account ID       the Linked Helper account number the instance is running (from the
 *                       instance window title - the number that is a nuisance to re-derive)
 *   Machine Address     hostname + public IP
 *   Machine Tailscale   tailnet name + 100.x address (how Guy reaches it)
 *   Machine Status      one line: runner state, LinkedIn state, LH version, disk, launcher
 *   Machine Last Seen   timestamp of this report
 *
 * Why this exists (decided 10 Sep 2026 after Rick Wong's build): the fields above were being
 * written by hand after each build, or not at all, and a machine that goes quiet was invisible
 * until leads stopped arriving. With every machine reporting, "last seen" on the row answers
 * "is it alive?" from Airtable, for the whole fleet, without remoting in.
 *
 * Auth: per-client shared secret in the client's 'Machine Report Secret' field, sent as the
 * x-lh-machine-secret header. Timing-safe compare. No secret on the row = every report for that
 * client is rejected (the row is not writable until Guy mints one). Same pattern as the
 * Fireflies webhook: per-client URL, per-client secret, no cross-tenant ambiguity.
 *
 * Endpoints:
 *   GET  /webhooks/lh-machine/:clientId             probe - client known, secret configured
 *   POST /webhooks/lh-machine/:clientId             the report (JSON body from lh-watchdog.py)
 *   GET  /webhooks/lh-machine/:clientId/clipboard   collect text left for this machine's clipboard
 *   POST /webhooks/lh-machine/:clientId/visit-misses  people it could not visit after 3 tries -> Guy emailed
 *
 * The route never trusts the body for identity: the client comes from the URL, the secret from
 * the row. Body fields are strings/numbers only; anything odd is clipped, never echoed.
 *
 * The clipboard endpoint (added 17 Sep 2026, see services/machineClipboardStore.js) is the fix
 * for "I can copy on my machine but I cannot paste into the VPS". It is polled by
 * lh-clipboard.py, behind the SAME per-client secret, so a machine can only ever collect its own
 * client's text. It is a GET that consumes: the body is handed over once and deleted.
 */

const express = require('express');
const crypto = require('crypto');
const { createSafeLogger } = require('../utils/loggerHelper');
const clientService = require('../services/clientService');
const lhSignoutWatch = require('../services/lhSignoutWatch');
const lhCampaignWatch = require('../services/lhCampaignWatch');
const lhSilentWatch = require('../services/lhSilentWatch');
const { MASTER_TABLES } = require('../constants/airtableUnifiedConstants');

const router = express.Router();
const log = createSafeLogger({ module: 'lhMachineRoutes' });

const FIELDS = {
  secret: 'Machine Report Secret',
  accountId: 'LH Account ID',
  address: 'Machine Address',
  tailscale: 'Machine Tailscale',
  status: 'Machine Status',
  lastSeen: 'Machine Last Seen',
  lastBackup: 'Machine Last Backup',
};

function clip(v, n = 120) {
  if (v === undefined || v === null) return '';
  return String(v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, n);
}

/** Timing-safe equality on the stored secret vs the header. Fails closed on anything odd. */
function secretMatches(header, stored) {
  const a = Buffer.from(clip(header, 200));
  const b = Buffer.from(clip(stored, 200));
  if (!a.length || !b.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * How long ago, in plain words, for the status line. Anything we cannot parse reads
 * as 'never' rather than as a number nobody can trust.
 */
function ageWords(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return 'never';
  const hrs = Math.floor((Date.now() - t) / 3600000);
  if (hrs < 1) return 'just now';
  if (hrs < 48) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

/** One human line for the Machine Status field, from the watchdog's health + machine blocks. */
function statusLine(body) {
  const h = body.health || {};
  const m = body.machine || {};
  const parts = [];
  parts.push(clip(h.state || 'UNKNOWN', 20));
  if (h.linkedin) parts.push(`LinkedIn ${clip(h.linkedin, 20)}`);
  if (h.version) parts.push(`LH ${clip(h.version, 20)}`);
  if (m.launcher) parts.push(`Launcher ${clip(m.launcher, 20)}`);
  if (m.disk_pct !== undefined && m.disk_pct !== null && m.disk_pct !== '') parts.push(`disk ${clip(m.disk_pct, 6)}%`);
  const actions = Array.isArray(body.actions) ? body.actions.map((a) => clip(a, 40)).filter(Boolean) : [];
  if (actions.length) parts.push(`did: ${actions.join(', ')}`);
  // The backup line rides along on every report so "is it alive?" and "is it backed up?"
  // are the same glance. A machine with no backup job says so rather than staying silent -
  // silence is what let every machine go unbacked from 8 to 19 Sep 2026.
  const b = body.backup || {};
  if (b.last_ok || b.result) {
    parts.push(`backup ${b.result === 'ok' ? 'ok' : 'FAILING'} ${ageWords(b.last_ok)}`);
  } else {
    parts.push('backup NOT INSTALLED');
  }
  // The client's web link (29 Sep 2026). Only machines that have one report it, so a machine
  // still on the desktop icon stays quiet. DOWN here means the client cannot get in - and
  // without this line the first person to find out would be the client.
  if (m.browser === 'up') parts.push('web link ok');
  else if (m.browser === 'down') parts.push('web link DOWN');
  // The machine finishing its own setup after the owner's first sign-in (lh-first-run.py,
  // 29 Sep 2026). Nobody is told when a client signs in, by design - this line is how it is seen.
  // The machine stops sending it a week after the last change.
  const setup = clip(body.setup, 90);
  if (setup) parts.push(`setup ${setup}`);
  return parts.join(' | ').slice(0, 250);
}

/**
 * Shared front door for the authenticated machine endpoints: resolve the client from the URL,
 * check the stored secret against the header, fail closed. Returns the client, or null after
 * having already answered 401/500 - callers just return when it hands back null.
 */
async function authenticateMachine(req, res) {
  const clientId = clip(req.params.clientId, 80);
  let client = null;
  try {
    client = await clientService.getClientById(clientId);
  } catch (e) {
    log.error(`LH-MACHINE lookup failed for ${clientId}: ${e.message}`);
    res.status(500).json({ ok: false, error: 'lookup failed' });
    return null;
  }
  if (!client || !client.machineReportSecret) {
    log.warn(`LH-MACHINE ${!client ? 'unknown client' : 'no report secret stored'} (${clientId}) - rejecting`);
    res.status(401).json({ ok: false, error: 'unauthorised' });
    return null;
  }
  if (!secretMatches(req.get('x-lh-machine-secret'), client.machineReportSecret)) {
    log.warn(`LH-MACHINE bad secret for ${clientId} - rejecting`);
    res.status(401).json({ ok: false, error: 'unauthorised' });
    return null;
  }
  return client;
}

router.get('/webhooks/lh-machine/:clientId', async (req, res) => {
  let client = null;
  try { client = await clientService.getClientById(req.params.clientId); } catch (_e) { /* reported below */ }
  return res.json({
    client_found: !!client,
    secret_configured: !!client?.machineReportSecret,
    last_seen: client?.machineLastSeen || null,
  });
});

router.post('/webhooks/lh-machine/:clientId', express.json({ limit: '32kb' }), async (req, res) => {
  const clientId = clip(req.params.clientId, 80);
  const client = await authenticateMachine(req, res);
  if (!client) return undefined;

  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const h = body.health || {};
  const m = body.machine || {};

  const fields = {
    [FIELDS.status]: statusLine(body),
    [FIELDS.lastSeen]: new Date().toISOString(),
  };
  // Only overwrite the identity fields when the machine actually knows them - a report from
  // a cycle where the instance window was NOT OPEN carries no account/version and must not
  // blank what a healthy cycle wrote.
  const accountId = clip(h.account || body.account_id, 20);
  if (accountId && accountId !== '0') fields[FIELDS.accountId] = accountId;
  const address = [clip(m.hostname, 60), clip(m.public_ip, 45)].filter(Boolean).join(' ');
  if (address) fields[FIELDS.address] = address;
  const ts = [clip(m.tailscale_name, 60), clip(m.tailscale_ip, 45)].filter(Boolean).join(' ');
  if (ts) fields[FIELDS.tailscale] = ts;
  // Only ever move this forward on a report that carries a real success. A machine whose
  // backup job has just been removed, or whose state file is unreadable, must keep the old
  // date and age into the alert - never quietly blank itself and look like a new machine.
  const lastOk = clip(body.backup && body.backup.last_ok, 40);
  if (lastOk && Number.isFinite(Date.parse(lastOk))) fields[FIELDS.lastBackup] = new Date(lastOk).toISOString();

  // LinkedIn signed out (services/lhSignoutWatch.js, 8 Oct 2026): stamp when it last read signed
  // in, and decide whether this report is the one that tells the coach. Rides the same write.
  const signout = lhSignoutWatch.signoutStep({
    linkedin: h.linkedin,
    lastSignedIn: client.linkedinLastSignedIn,
    alertedAt: client.linkedinSignOutAlerted,
  });

  // The campaign itself (services/lhCampaignWatch.js, 8 Oct 2026): first action, last invitation,
  // people waiting - and whether the trial is about to end, the campaign has gone quiet, or (16 Oct)
  // a campaign has sat paused for two hours with people waiting in it.
  // A machine still on the old watchdog sends no `campaign` block, and nothing happens.
  const campaignReport = (body.campaign && typeof body.campaign === 'object') ? body.campaign : null;
  // The licence line off Linked Helper's own screen (28 Oct 2026): its real end date, a paid
  // licence proven by itself, and a same-day alert when a licence does not switch on.
  const licenceReport = (body.licence && typeof body.licence === 'object') ? body.licence : null;
  const licence = lhCampaignWatch.licenceStep({
    licence: licenceReport,
    client: {
      licenceEnds: client.lhLicenceEnds, licenceLapsedAlerted: client.licenceLapsedAlerted,
      licenceBought: client.lhLicenceBought,
    },
  });
  const campaign = lhCampaignWatch.campaignStep({
    report: campaignReport,
    client: {
      trialWarningSent: client.trialWarningSent,
      licenceBought: client.lhLicenceBought || licence.fields[lhCampaignWatch.FIELDS.licenceBought],
      quietCampaignAlerted: client.quietCampaignAlerted,
      campaignPausedSince: client.campaignPausedSince, pausedCampaignAlerted: client.pausedCampaignAlerted,
    },
    // The runner state (RUNNING / IDLE) decides "runner-off" against "stopped" (28 Oct 2026);
    // LinkedIn signed out beats both (Rick Wong, 12 Dec 2026 - told to press Start while signed out).
    health: { state: h.state, linkedin: h.linkedin },
    licence: licenceReport,
  });
  // Silent machine (services/lhSilentWatch.js, 7 Dec 2026): any report ends a silence the server
  // timer alerted about, and earns an all-clear.
  const silence = lhSilentWatch.recoveryStep({ alertedAt: client.machineSilentAlerted, lastSeen: client.machineLastSeen });
  const extra = { ...signout.fields, ...campaign.fields, ...licence.fields, ...silence.fields };
  // Each campaign's week (16 Oct 2026), kept for the Monday numbers email
  // (services/lhWeeklyCampaignReport.js). Not awaited, never throws; an older watchdog sends none.
  if (campaignReport && Array.isArray(campaignReport.campaigns)) {
    require('../services/lhWeeklyCampaignReport').saveSnapshot(client.clientId || clientId, require('../services/lhCampaignList').withoutInternal(campaignReport.campaigns));
  }
  // Every unarchived campaign (23 Oct 2026) - the "applies to" picker on scoring attributes and the
  // Today campaign picker (services/lhCampaignList.js). Same: not awaited, never throws.
  if (campaignReport && Array.isArray(campaignReport.all_campaigns)) {
    require('../services/lhCampaignList').saveList(client.clientId || clientId, campaignReport.all_campaigns);
  }

  try {
    const base = clientService.initializeClientsBase();
    try {
      await base(MASTER_TABLES.CLIENTS).update(client.id, { ...fields, ...extra }, { typecast: true });
    } catch (e) {
      // The watch fields must never cost the machine its status line: if they are the
      // problem (not created on the master table yet), write the report without them.
      if (!Object.keys(extra).length) throw e;
      log.error(`LH-MACHINE ${clientId}: watch fields not written (${e.message}) - writing the report without them`);
      await base(MASTER_TABLES.CLIENTS).update(client.id, fields, { typecast: true });
      signout.alert = false;
      signout.recovered = false;
      campaign.trialWarn = false;
      campaign.quietAlert = false;
      campaign.quietRecovered = false;
      campaign.pausedAlert = false;
      campaign.pausedRecovered = false;
      licence.lapseAlert = false;
      licence.lapseCleared = false;
      silence.recovered = false;
    }
    clientService.clearCache();
  } catch (e) {
    // A missing field on the master table lands here (rollout not run yet) - say so plainly.
    log.error(`LH-MACHINE write failed for ${clientId}: ${e.message}`);
    return res.status(500).json({ ok: false, error: 'write failed' });
  }
  log.info(`LH-MACHINE ${clientId}: ${fields[FIELDS.status]}`);
  // Told only after the stamp is written, so a failed write can never send it twice. Not awaited:
  // the machine's report is answered now, and a mail failure is logged inside, never thrown.
  if (signout.alert) {
    lhSignoutWatch.sendSignoutAlert({ client, state: clip(h.linkedin, 20), lastSignedIn: client.linkedinLastSignedIn })
      .catch((e) => log.error(`LH-SIGNOUT ${clientId} alert failed: ${e.message}`));
  } else if (signout.recovered) {
    lhSignoutWatch.sendRecoveredNote({ client })
      .catch((e) => log.error(`LH-SIGNOUT ${clientId} recovered note failed: ${e.message}`));
  }
  if (silence.recovered) {
    lhSilentWatch.sendAllClear({ client, silentMs: silence.silentMs })
      .catch((e) => log.error(`LH-SILENT ${clientId} all-clear failed: ${e.message}`));
  }
  const fresh = { ...client, machineStatus: fields[FIELDS.status] };
  if (campaign.trialWarn) {
    lhCampaignWatch.sendCampaignAlert({ client: fresh, alert: 'trial', report: campaignReport, licence: licenceReport })
      .catch((e) => log.error(`LH-CAMPAIGN ${clientId} trial warning failed: ${e.message}`));
  }
  if (campaign.quietAlert) {
    lhCampaignWatch.sendCampaignAlert({ client: fresh, alert: 'quiet', kind: campaign.kind, report: campaignReport })
      .catch((e) => log.error(`LH-CAMPAIGN ${clientId} quiet alert failed: ${e.message}`));
  } else if (campaign.quietRecovered) {
    lhCampaignWatch.sendSendingAgainNote({ client: fresh })
      .catch((e) => log.error(`LH-CAMPAIGN ${clientId} sending-again note failed: ${e.message}`));
  }
  if (campaign.pausedAlert) {
    lhCampaignWatch.sendCampaignAlert({ client: fresh, alert: 'paused', paused: campaign.paused, report: campaignReport })
      .catch((e) => log.error(`LH-CAMPAIGN ${clientId} paused alert failed: ${e.message}`));
  } else if (campaign.pausedRecovered) {
    lhCampaignWatch.sendPausedClearedNote({ client: fresh })
      .catch((e) => log.error(`LH-CAMPAIGN ${clientId} paused-cleared note failed: ${e.message}`));
  }
  if (licence.lapseAlert) {
    lhCampaignWatch.sendLicenceLapsedAlert({ client: fresh, reading: licence.reading })
      .catch((e) => log.error(`LH-LICENCE ${clientId} not-active alert failed: ${e.message}`));
  } else if (licence.lapseCleared) {
    lhCampaignWatch.sendLicenceActiveNote({ client: fresh, reading: licence.reading })
      .catch((e) => log.error(`LH-LICENCE ${clientId} active note failed: ${e.message}`));
  }
  return res.json({ ok: true, wrote: Object.keys({ ...fields, ...extra }) });
});

/**
 * Collect whatever has been left for this machine's clipboard. Polled by lh-clipboard.py every
 * couple of seconds WHILE SOMEONE IS LOOKING AT THE SCREEN, and otherwise only as a slow
 * heartbeat - so an unwatched machine costs nothing and a watched one feels instant.
 *
 * A GET that consumes, deliberately: handing the text over IS the delivery, and a clipboard item
 * that stayed on our server after it landed would be a copy of somebody's password we have no
 * reason to keep. Empty is the normal answer and stays cheap.
 */
router.get('/webhooks/lh-machine/:clientId/clipboard', async (req, res) => {
  const client = await authenticateMachine(req, res);
  if (!client) return undefined;

  let body = null;
  try {
    body = await require('../services/machineClipboardStore').takeForMachine(client.clientId);
  } catch (e) {
    log.error(`LH-MACHINE clipboard read failed for ${client.clientId}: ${e.message}`);
    return res.status(500).json({ ok: false, error: 'read failed' });
  }
  if (body) log.info(`LH-MACHINE ${client.clientId} collected ${body.length} clipboard chars`);
  // Never echo the text back in a log line - it is the client's, and it may be a password.
  return res.json({ ok: true, clipboard: body });
});

/**
 * Reconnect removals (docs/RECONNECT-BUILD-PLAN.md): the profile links of the people this client
 * approved for disconnection and that this machine has not collected yet. Polled by lh-removals.py
 * shortly before the removal campaign's night window, behind the same per-client secret - a machine
 * can only ever collect its own client's list. GET hands the list over; POST { queued: [keys] } is
 * the machine confirming it has put them in the campaign, and only then are they marked handed over.
 * Empty for a client without the disconnects switch.
 */
router.get('/webhooks/lh-machine/:clientId/removals', async (req, res) => {
  const client = await authenticateMachine(req, res);
  if (!client) return undefined;
  try {
    const people = await require('../services/reconnectDisconnects').pendingForMachine(client);
    if (people.length) log.info(`LH-MACHINE ${client.clientId} collected ${people.length} removal(s)`);
    return res.json({ ok: true, people });
  } catch (e) {
    log.error(`LH-MACHINE removals read failed for ${client.clientId}: ${e.message}`);
    return res.status(500).json({ ok: false, error: 'read failed' });
  }
});

router.post('/webhooks/lh-machine/:clientId/removals', express.json({ limit: '256kb' }), async (req, res) => {
  const client = await authenticateMachine(req, res);
  if (!client) return undefined;
  try {
    const r = await require('../services/reconnectDisconnects').markQueued(client.clientId, (req.body || {}).queued);
    log.info(`LH-MACHINE ${client.clientId} confirmed ${r.count || 0} removal(s) queued`);
    return res.json(r);
  } catch (e) {
    log.error(`LH-MACHINE removals confirm failed for ${client.clientId}: ${e.message}`);
    return res.status(500).json({ ok: false, error: 'write failed' });
  }
});

/**
 * POST /webhooks/lh-machine/:clientId/connected-dates   { people: [{ slug, connected_at }] }
 * The nightly "My own connections" run reports the connections it SKIPPED because a campaign already
 * holds them - their profile address and the day they connected, both read off the My Connections
 * page it reads anyway. The matching lead's Date Connected is filled where it is blank; nothing is
 * ever overwritten (services/connectedDateFill.js). Costs the machine no profile visit and no send.
 */
router.post('/webhooks/lh-machine/:clientId/connected-dates', express.json({ limit: '256kb' }), async (req, res) => {
  const client = await authenticateMachine(req, res);
  if (!client) return undefined;
  try {
    const r = await require('../services/connectedDateFill').fillConnectedDates(client, (req.body || {}).people);
    if (r.ok && !r.off) log.info(`LH-MACHINE ${client.clientId} reported ${r.received} connected date(s): ${r.filled} filled, ${r.dated} already dated, ${r.noLead} not leads yet`);
    return res.status(r.ok ? 200 : 500).json(r);
  } catch (e) {
    log.error(`LH-MACHINE connected-dates failed for ${client.clientId}: ${e.message}`);
    return res.status(500).json({ ok: false, error: 'write failed' });
  }
});

/**
 * Overnight fill-ins (services/leadFillIns.js, 27 Nov 2026): the profile links of contacts this
 * client made into leads, whose profile nobody has fetched yet. Collected by the nightly "My own
 * connections" run (lh-own-connections.py), which adds them to that campaign ahead of its own picks
 * so Linked Helper visits them and sends the full profile. GET hands the list over; POST
 * { queued: [slugs] } is the machine confirming, and only then do they stop being offered. Empty for
 * a client the nightly collection is not switched on for.
 */
router.get('/webhooks/lh-machine/:clientId/fill-ins', async (req, res) => {
  const client = await authenticateMachine(req, res);
  if (!client) return undefined;
  try {
    const people = await require('../services/leadFillIns').pendingForMachine(client);
    if (people.length) log.info(`LH-MACHINE ${client.clientId} collected ${people.length} fill-in(s)`);
    return res.json({ ok: true, people });
  } catch (e) {
    log.error(`LH-MACHINE fill-ins read failed for ${client.clientId}: ${e.message}`);
    return res.status(500).json({ ok: false, error: 'read failed' });
  }
});

router.post('/webhooks/lh-machine/:clientId/fill-ins', express.json({ limit: '64kb' }), async (req, res) => {
  const client = await authenticateMachine(req, res);
  if (!client) return undefined;
  try {
    const r = await require('../services/leadFillIns').markQueued(client.clientId, (req.body || {}).queued);
    log.info(`LH-MACHINE ${client.clientId} confirmed ${r.count || 0} fill-in(s) queued`);
    return res.status(r.ok ? 200 : 500).json(r);
  } catch (e) {
    log.error(`LH-MACHINE fill-ins confirm failed for ${client.clientId}: ${e.message}`);
    return res.status(500).json({ ok: false, error: 'write failed' });
  }
});

/**
 * Searches of the client's own connections (services/connectionSearches.js, 28 Nov 2026 - step 2 of
 * docs/CONNECTIONS-SEARCH-BUILD-PLAN.md). Polled by lh-connection-search.py. GET hands over the
 * search to work on (the one already collecting, else the oldest waiting); POST { searchId, stage,
 * collected, error, people: [profile slugs] } reports on it. A machine only ever sees its own client's.
 */
router.get('/webhooks/lh-machine/:clientId/connection-searches', async (req, res) => {
  const client = await authenticateMachine(req, res);
  if (!client) return undefined;
  try {
    const search = await require('../services/connectionSearches').takeForMachine(client.clientId);
    return res.json({ ok: true, search });
  } catch (e) {
    log.error(`LH-MACHINE connection-search read failed for ${client.clientId}: ${e.message}`);
    return res.status(500).json({ ok: false, error: 'read failed' });
  }
});

router.post('/webhooks/lh-machine/:clientId/connection-searches', express.json({ limit: '256kb' }), async (req, res) => {
  const client = await authenticateMachine(req, res);
  if (!client) return undefined;
  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  try {
    const r = await require('../services/connectionSearches').reportFromMachine(client.clientId, clip(body.searchId, 40), body);
    log.info(`LH-MACHINE ${client.clientId} connection-search ${clip(body.searchId, 40)}: ${body.stage || 'people'} -> ${r.status || r.error}${r.added ? `, ${r.added} people tied to it` : ''}`);
    return res.status(r.ok ? 200 : 400).json(r);
  } catch (e) {
    log.error(`LH-MACHINE connection-search report failed for ${client.clientId}: ${e.message}`);
    return res.status(500).json({ ok: false, error: 'write failed' });
  }
});

/**
 * People a machine could not visit after several tries (scripts/linked-helper/lh-visit-retry.py,
 * 29 Nov 2026). The machine gives a failed profile visit another go by itself; when someone has
 * failed three times it stops and says so here, once, and Guy is emailed their name
 * (services/lhVisitMisses.js). A 500 tells the machine the email did not go, so it reports again.
 */
router.post('/webhooks/lh-machine/:clientId/visit-misses', express.json({ limit: '64kb' }), async (req, res) => {
  const client = await authenticateMachine(req, res);
  if (!client) return undefined;
  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  try {
    const r = await require('../services/lhVisitMisses').reportFromMachine(client, body);
    return res.status(r.ok ? 200 : 500).json(r);
  } catch (e) {
    log.error(`LH-MACHINE visit-misses report failed for ${client.clientId}: ${e.message}`);
    return res.status(500).json({ ok: false, error: 'report failed' });
  }
});

/**
 * A file for this machine to fetch (services/machineFileStore.js, 30 Sep 2026). Polled by
 * lh-clipboard.py on the same cadence as the clipboard. What is handed over is a LINK - the
 * machine does the fetching, so nothing large ever passes through this server. Handed over once:
 * the row is marked fetching, so the next poll two seconds later starts nothing.
 */
router.get('/webhooks/lh-machine/:clientId/files', async (req, res) => {
  const client = await authenticateMachine(req, res);
  if (!client) return undefined;
  let job = null;
  try {
    job = await require('../services/machineFileStore').takeForMachine(client.clientId);
  } catch (e) {
    log.error(`LH-MACHINE file read failed for ${client.clientId}: ${e.message}`);
    return res.status(500).json({ ok: false, error: 'read failed' });
  }
  if (job) log.info(`LH-MACHINE ${client.clientId} collected a ${job.service || 'file'} link (${job.id})`);
  return res.json({ ok: true, file: job });
});

/**
 * The machine saying how the fetch went - arrived, how big and whose export, or why not. This
 * is what the person is told when they ask "did my file arrive?", so a failure here matters as
 * much as a success: a link that needs a sign-in fetches a web page, and only the machine knows.
 */
router.post('/webhooks/lh-machine/:clientId/files', express.json({ limit: '16kb' }), async (req, res) => {
  const client = await authenticateMachine(req, res);
  if (!client) return undefined;
  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const recorded = await require('../services/machineFileStore').reportFromMachine(client.clientId, clip(body.id, 40), body);
  return res.json({ ok: true, recorded });
});

/**
 * Campaign top-ups (services/lhTopUpStore.js, 5 Nov 2026). Polled by lh-clipboard.py on the same
 * cadence as the clipboard, behind the same per-client secret - a machine only ever collects its
 * own client's search. GET hands over the one queued job (marking it applying); POST is the machine
 * reporting - applied, progress while Linked Helper walks the search, final when it has finished -
 * and the final report is what the client is emailed (services/lhTopUp.js afterMachineReport).
 * `live:false` in the reply tells the machine a newer top-up has replaced this one, so it stops.
 */
router.get('/webhooks/lh-machine/:clientId/topups', async (req, res) => {
  const client = await authenticateMachine(req, res);
  if (!client) return undefined;
  let job = null;
  try {
    job = await require('../services/lhTopUpStore').takeForMachine(client.clientId);
  } catch (e) {
    log.error(`LH-MACHINE top-up read failed for ${client.clientId}: ${e.message}`);
    return res.status(500).json({ ok: false, error: 'read failed' });
  }
  if (job) log.info(`LH-MACHINE ${client.clientId} collected top-up ${job.id} (campaign ${job.campaign_id})`);
  return res.json({ ok: true, topup: job });
});

router.post('/webhooks/lh-machine/:clientId/topups', express.json({ limit: '16kb' }), async (req, res) => {
  const client = await authenticateMachine(req, res);
  if (!client) return undefined;
  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const topups = require('../services/lhTopUpStore');
  const row = await topups.reportFromMachine(client.clientId, clip(body.id, 40), body);
  if (row) {
    require('../services/lhTopUp').afterMachineReport(client.clientId, row)
      .catch((e) => log.error(`LH-MACHINE top-up notify failed for ${client.clientId}: ${e.message}`));
  }
  return res.json({ ok: true, live: !!row, status: row ? row.status : null });
});

/**
 * Campaign message + working hours (services/lhCampaignSettingsStore.js, 7 Nov 2026). Polled by
 * lh-clipboard.py on the same rule as top-ups. settings-snapshot = the machine's current message +
 * hours for every live campaign (sent when it changes); settings-changes GET hands over the one
 * change the owner confirmed in Claude, POST is the machine saying how it went.
 */
router.post('/webhooks/lh-machine/:clientId/settings-snapshot', express.json({ limit: '256kb' }), async (req, res) => {
  const client = await authenticateMachine(req, res);
  if (!client) return undefined;
  const saved = await require('../services/lhCampaignSettingsStore').saveSnapshot(client.clientId, req.body || {});
  return res.json({ ok: saved });
});

router.get('/webhooks/lh-machine/:clientId/settings-changes', async (req, res) => {
  const client = await authenticateMachine(req, res);
  if (!client) return undefined;
  const change = await require('../services/lhCampaignSettingsStore').takeForMachine(client.clientId);
  if (change) log.info(`LH-MACHINE ${client.clientId} collected settings change ${change.id} (${change.kind}, campaign ${change.campaign_id})`);
  return res.json({ ok: true, change });
});

router.post('/webhooks/lh-machine/:clientId/settings-changes', express.json({ limit: '32kb' }), async (req, res) => {
  const client = await authenticateMachine(req, res);
  if (!client) return undefined;
  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const row = await require('../services/lhCampaignSettingsStore').reportFromMachine(client.clientId, clip(body.id, 40), body);
  if (row && row.status === 'failed') {
    require('../services/wingguyCampaignSettingsMcp').emailFailure(client.clientId, row)
      .catch((e) => log.error(`LH-MACHINE settings failure email for ${client.clientId} failed: ${e.message}`));
  }
  return res.json({ ok: true, status: row ? row.status : null });
});

module.exports = router;
