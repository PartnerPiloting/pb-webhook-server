/**
 * The silent-machine alert - tells Guy when a Linked Helper machine stops reporting in.
 *
 * Every machine's watchdog reports to routes/linkedHelperMachineRoutes.js every five minutes,
 * stamping 'Machine Last Seen'. Every other machine alert (LinkedIn signed out, campaign quiet,
 * licence) fires FROM that report - so a machine that goes completely dark sends no report and
 * trips none of them. This one runs on the server's own timer and looks for the silence itself.
 *
 * WHY IT EXISTS. David Gould's brand-new OVH machine went off the internet at 5:32pm on Sat 5 Dec
 * 2026 - tunnel, Tailscale and reports all in the same second - and stayed dark. Nothing told
 * Guy; David found it himself that evening and emailed. Guy McPhee's machine had by then been
 * silent since 9 Nov, a month, also unnoticed. The backup watcher could not see either: it only
 * judges backups, and David's was not installed yet.
 *
 * The rule: a machine with a Machine Report Secret (it has been built), whose client is not
 * paused, and that HAS reported before, alerts once when its last report is over an hour old.
 * The nightly 3am reboot takes minutes and a struggling Linked Helper still reports, so an hour
 * of nothing means the machine itself is off, frozen or cut off. Stamped on 'Machine Silent
 * Alerted' BEFORE the email goes, so a mail failure can never send it twice; the next report
 * clears the stamp and sends an all-clear (routes/linkedHelperMachineRoutes.js -> recoveryStep).
 *
 * Coach-only: a dark machine is Guy's to look at, and the client has usually noticed nothing.
 * LH_SILENT_WATCH=off kills the timer.
 */

const clientService = require('./clientService');
const { createSafeLogger } = require('../utils/loggerHelper');
const { MASTER_TABLES } = require('../constants/airtableUnifiedConstants');

const log = createSafeLogger({ module: 'lhSilentWatch' });

const SILENT_AFTER_MS = 60 * 60 * 1000;      // an hour - twelve missed reports
const PASS_INTERVAL_MS = 15 * 60 * 1000;     // look every quarter hour
const TZ = 'Australia/Brisbane';

const FIELDS = {
  lastSeen: 'Machine Last Seen',
  alerted: 'Machine Silent Alerted',
  secret: 'Machine Report Secret',
  address: 'Machine Address',
  tailscale: 'Machine Tailscale',
  link: 'Machine Link',
};

function whenWords(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return 'never';
  return new Intl.DateTimeFormat('en-AU', {
    timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
  }).format(new Date(t)).replace(/,/g, '').replace(/\s?(am|pm)/i, (m) => m.trim().toLowerCase());
}

function durationWords(ms) {
  const mins = Math.max(0, Math.round(ms / 60000));
  if (mins < 120) return `${mins} minute${mins === 1 ? '' : 's'}`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}`;
  const days = Math.floor(hours / 24);
  return `${days} days`;
}

/**
 * Pure: which machines have just gone silent. `rows` are plain objects
 * { clientId, name, status, secret, lastSeen, alerted, address, tailscale, link }.
 */
function silentMachines(rows, now = Date.now()) {
  const out = [];
  for (const r of rows || []) {
    if (!r || !r.secret) continue;                                         // no machine built
    if (String(r.status || '').toLowerCase() === 'paused') continue;       // not watched while paused
    const seen = Date.parse(r.lastSeen || '');
    if (!Number.isFinite(seen)) continue;                                  // never reported - still being built
    if (r.alerted) continue;                                               // already told, this episode
    const silentMs = now - seen;
    if (silentMs > SILENT_AFTER_MS) out.push({ ...r, silentMs });
  }
  return out.sort((a, b) => b.silentMs - a.silentMs);
}

/**
 * Pure: what a report from a machine does to the silent stamp. Any report at all ends the
 * silence; only a machine we alerted about gets the all-clear.
 */
function recoveryStep({ alertedAt, lastSeen, now = Date.now() }) {
  if (!alertedAt) return { fields: {}, recovered: false };
  const since = Date.parse(lastSeen || '');
  return {
    fields: { [FIELDS.alerted]: null },
    recovered: true,
    silentMs: Number.isFinite(since) ? now - since : null,
  };
}

function ipOf(text) {
  const m = String(text || '').match(/(\d{1,3}(?:\.\d{1,3}){3})/);
  return m ? m[1] : '';
}

function buildAlert(machines, now = Date.now()) {
  const one = machines.length === 1;
  const subject = one
    ? `${machines[0].name}'s Linked Helper machine has gone silent`
    : `${machines.length} Linked Helper machines have gone silent`;

  const rowHtml = (m) => {
    const ip = ipOf(m.address);
    const ts = ipOf(m.tailscale);
    return `<li style="margin-bottom:8px"><b>${m.name}</b> - last heard from ${whenWords(m.lastSeen)} (${durationWords(m.silentMs)} ago)` +
      `${ip ? `<br>Public address ${ip}` : ''}${ts ? ` - Tailscale ${ts}` : ''}</li>`;
  };
  const html = `
    <p>${one ? 'This machine has' : 'These machines have'} stopped reporting in. A working machine reports every five minutes,
    even when Linked Helper itself is having trouble - so ${one ? 'it is' : 'they are'} switched off, frozen, or cut off from
    the internet. ${one ? 'Its' : 'Their'} campaign${one ? ' is' : 's are'} not sending and ${one ? 'its' : 'their'} web link will not open.</p>
    <ul style="font-family:system-ui,sans-serif;font-size:14px;padding-left:18px">${machines.map(rowHtml).join('')}</ul>
    <p><b>What to check</b></p>
    <ol style="font-size:14px">
      <li>Is it answering at all? <code>ping</code> the public address, or try Tailscale. If it answers, it is the reporting, not the machine.</li>
      <li>If nothing answers, look at the supplier's control panel (on OVH that is the client's own account - ask them for a
      screenshot of their vps- page). Suspended or expired = the account. Running = frozen: press Restart, and everything
      starts again by itself.</li>
    </ol>
    <p style="color:#555;font-size:13px">You'll get one email per machine per episode, and an all-clear when it reports again.</p>`;
  const text = machines.map((m) => `${m.name}: last heard from ${whenWords(m.lastSeen)} (${durationWords(m.silentMs)} ago)`).join('\n');
  return { subject, html, text };
}

function buildAllClear({ name, silentMs }) {
  const subject = `${name}'s Linked Helper machine is reporting again`;
  const gap = Number.isFinite(silentMs) ? ` after ${durationWords(silentMs)} of silence` : '';
  const text = `${name}'s Linked Helper machine has reported in again${gap}. Its web link and campaign should be back by themselves within a few minutes.`;
  return { subject, html: `<p>${text}</p>`, text };
}

async function readRows() {
  const base = clientService.initializeClientsBase();
  const rows = await base(MASTER_TABLES.CLIENTS).select({
    fields: [FIELDS.lastSeen, FIELDS.alerted, FIELDS.secret, FIELDS.address, FIELDS.tailscale, FIELDS.link,
      'Client Name', 'Client ID', 'Status'],
  }).all();
  return rows.map((r) => ({
    recordId: r.id,
    clientId: String(r.get('Client ID') || '').trim(),
    name: String(r.get('Client Name') || r.get('Client ID') || 'unknown').trim(),
    status: r.get('Status') || '',
    secret: !!r.get(FIELDS.secret),
    lastSeen: r.get(FIELDS.lastSeen) || null,
    alerted: r.get(FIELDS.alerted) || null,
    address: r.get(FIELDS.address) || '',
    tailscale: r.get(FIELDS.tailscale) || '',
    link: r.get(FIELDS.link) || '',
  }));
}

/**
 * One pass: find newly silent machines, stamp them, email Guy once. ?dry=1 reports only.
 * deps (tests): { rows, stamp, send, now }.
 */
async function runSilentWatch({ dryRun = false, deps = {} } = {}) {
  const now = deps.now || Date.now();
  const rows = deps.rows || await readRows();
  const watched = rows.filter((r) => r.secret && String(r.status || '').toLowerCase() !== 'paused' && r.lastSeen);
  const fresh = silentMachines(rows, now);
  const stillSilent = watched.filter((r) => r.alerted).map((r) => r.name);
  const summary = {
    checked: watched.length,
    newlySilent: fresh.map((m) => ({ name: m.name, lastSeen: m.lastSeen, silentFor: durationWords(m.silentMs) })),
    alreadyAlerted: stillSilent,
  };
  if (!fresh.length) return { ...summary, emailed: false };

  log.error(`LH-SILENT ${fresh.map((m) => `${m.name} (${durationWords(m.silentMs)})`).join(', ')}`);
  if (dryRun) return { ...summary, emailed: false, dryRun: true };

  // Stamp first: a machine we could not stamp is left out of the email, so it is told next pass
  // rather than told every pass.
  const stamp = deps.stamp || (async (m) => {
    const base = clientService.initializeClientsBase();
    await base(MASTER_TABLES.CLIENTS).update(m.recordId, { [FIELDS.alerted]: new Date(now).toISOString() });
  });
  const stamped = [];
  for (const m of fresh) {
    try { await stamp(m); stamped.push(m); } catch (e) { log.error(`LH-SILENT ${m.name}: stamp failed (${e.message}) - not alerting`); }
  }
  if (!deps.stamp) { try { clientService.clearCache(); } catch (_e) { /* cache is best-effort */ } }
  if (!stamped.length) return { ...summary, emailed: false, error: 'could not stamp any row' };

  try {
    const send = deps.send || require('./emailNotificationService').sendAlertEmail;
    const { subject, html, text } = buildAlert(stamped, now);
    await send(subject, html, null, { text });
  } catch (e) {
    log.error(`LH-SILENT alert email failed: ${e.message}`);
    return { ...summary, emailed: false, emailError: e.message };
  }
  return { ...summary, emailed: true };
}

async function sendAllClear({ client, silentMs, deps = {} }) {
  try {
    const send = deps.send || require('./emailNotificationService').sendAlertEmail;
    const { subject, html, text } = buildAllClear({ name: client.clientName || client.clientId, silentMs });
    await send(subject, html, null, { text });
    return { ok: true };
  } catch (e) {
    log.warn(`LH-SILENT ${client.clientId} all-clear failed: ${e.message}`);
    return { ok: false, error: e.message };
  }
}

let intervalHandle = null;
let lastPass = null;

function startSilentWatch() {
  if (intervalHandle) return;
  if (String(process.env.LH_SILENT_WATCH || 'on').trim().toLowerCase() === 'off') { log.info('lh-silent-watch: off'); return; }
  const pass = () => runSilentWatch()
    .then((r) => { lastPass = { at: new Date().toISOString(), ...r }; })
    .catch((e) => { lastPass = { at: new Date().toISOString(), error: e.message }; log.error(`lh-silent-watch pass: ${e.message}`); });
  log.info('lh-silent-watch: starting (every 15 min)');
  setTimeout(pass, 2 * 60 * 1000);
  intervalHandle = setInterval(pass, PASS_INTERVAL_MS);
}

function getSilentWatchStatus() {
  return { running: !!intervalHandle, intervalMs: PASS_INTERVAL_MS, lastPass };
}

module.exports = {
  startSilentWatch, getSilentWatchStatus, runSilentWatch, silentMachines, recoveryStep, sendAllClear,
  buildAlert, buildAllClear, durationWords, whenWords, FIELDS, SILENT_AFTER_MS,
};
