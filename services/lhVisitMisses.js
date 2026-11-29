/**
 * "These people could not be visited" - the server end of scripts/linked-helper/lh-visit-retry.py
 * (29 Nov 2026).
 *
 * On a client's Linked Helper machine, a profile visit that fails is given another go by that
 * script. When someone has failed three times it stops trying and tells us here, once, and Guy is
 * emailed their name. That is the whole promise of the script: every person either reaches Wingguy
 * with their profile, or Guy is told who did not. Nobody is silently missing.
 *
 * Why it exists: on 28-29 Nov 2026, 8 of 13 visits to Guy's own connections failed overnight and
 * nothing said so - it was found by reading Linked Helper's records the next day. The same 8 people
 * all worked the following evening, so a miss is usually bad luck with the hour, not the person.
 *
 * Nothing is stored. The machine remembers who it has reported, so one person is one email.
 */

const { createSafeLogger } = require('../utils/loggerHelper');

const log = createSafeLogger({ module: 'lhVisitMisses' });
const MAX_PEOPLE = 50;

function clip(v, n) {
  if (v === undefined || v === null) return '';
  return String(v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, n);
}

/** Only what we will print, clipped; a row with no usable LinkedIn address is dropped. */
function cleanPeople(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const p of list.slice(0, MAX_PEOPLE)) {
    if (!p || typeof p !== 'object') continue;
    const slug = clip(p.slug, 120).replace(/^\/+|\/+$/g, '');
    if (!slug || !/^[A-Za-z0-9\-_%.]+$/.test(slug)) continue;
    const tries = Number.isFinite(Number(p.tries)) ? Math.max(1, Math.min(99, Math.round(Number(p.tries)))) : null;
    out.push({ slug, name: clip(p.name, 80), campaign: clip(p.campaign, 80), tries });
  }
  return out;
}

function htmlFrom(text) {
  const esc = String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;white-space:pre-wrap">${esc}</div>`;
}

/** The email to Guy. Plain words: who, on whose machine, what it means, what to do. */
function missEmail({ clientName, people }) {
  const n = people.length;
  const who = clientName || 'a client';
  const subject = n === 1
    ? `Linked Helper could not visit ${people[0].name || people[0].slug} (${who})`
    : `Linked Helper could not visit ${n} people (${who})`;
  const lines = people.map((p) => {
    const label = p.name ? `${p.name} - ` : '';
    const tail = [p.campaign ? `campaign "${p.campaign}"` : '', p.tries ? `${p.tries} tries` : ''].filter(Boolean).join(', ');
    return `- ${label}https://www.linkedin.com/in/${p.slug}/${tail ? ` (${tail})` : ''}`;
  });
  const text = [
    `On ${who}'s Linked Helper machine, ${n === 1 ? 'this person' : 'these people'} could not be visited after several tries, so ${n === 1 ? 'their profile has' : 'their profiles have'} not reached Wingguy:`,
    '',
    ...lines,
    '',
    'Each try was at least half an hour after the last, so this is not one bad patch. The machine has stopped trying them.',
    '',
    'What to do: open the link. If the profile has gone or is restricted, nothing more is needed. If it opens normally, tell Claude Code "retry the people Linked Helper could not visit" and it will put them back in the queue and look at why.',
  ].join('\n');
  return { subject, text, html: htmlFrom(text) };
}

/**
 * The machine's report. Returns { ok, emailed } - ok:false only when the email could not be sent,
 * so the machine keeps the people un-reported and tries again on its next run.
 */
async function reportFromMachine(client, body, deps = {}) {
  const people = cleanPeople(body && body.people);
  if (!people.length) return { ok: true, emailed: 0 };
  const email = missEmail({ clientName: clip(client && (client.clientName || client.clientId), 80), people });
  const send = deps.sendAlertEmail || require('./emailNotificationService').sendAlertEmail;
  const r = await send(email.subject, email.html, null, { text: email.text });
  if (r && r.success === false) {
    log.error(`LH-VISIT-MISSES ${client && client.clientId}: email failed - ${r.error}`);
    return { ok: false, error: 'email failed' };
  }
  log.info(`LH-VISIT-MISSES ${client && client.clientId}: Guy told about ${people.length} - ${people.map((p) => p.slug).join(', ')}`);
  return { ok: true, emailed: people.length };
}

module.exports = { cleanPeople, missEmail, reportFromMachine };
