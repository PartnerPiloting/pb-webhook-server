/**
 * One-off: tick {Lead Has Replied} on every existing lead who has written back on LinkedIn.
 * (Rick Wong, 1 Dec 2026 - the "They've replied" filter on Lead Search reads this tick; from now
 * on it is set as messages are saved, so this only fills in the past.) Test: utils/leadReplied.js.
 *
 * Usage:
 *   node scripts/backfill-lead-replied.js                  dry run, every active client
 *   node scripts/backfill-lead-replied.js --client=Rick-Wong
 *   node scripts/backfill-lead-replied.js --apply          write the ticks
 *
 * Only ever ADDS a tick - never unticks anyone. The dry run lists, per client, the senders it
 * counted as "the other side" most often: if the client's own name shows up there (their LinkedIn
 * name differs from their record), stop and fix the name before --apply.
 */

require('dotenv').config();
const Airtable = require('airtable');
const clientService = require('../services/clientService');
const { leadHasReplied, isClient, sendersOf } = require('../utils/leadReplied');

const APPLY = process.argv.includes('--apply');
const onlyArg = process.argv.slice(2).find((a) => a.startsWith('--client='));
const ONLY = onlyArg ? onlyArg.slice('--client='.length) : '';

function linkedinLines(notes) {
  const text = String(notes || '');
  const start = text.indexOf('=== LINKEDIN MESSAGES ===');
  if (start < 0) return '';
  const after = text.slice(start + 25);
  const end = after.search(/^=== .+ ===\s*$/m);
  return end < 0 ? after : after.slice(0, end);
}

async function runClient(airtable, client) {
  const base = airtable.base(client.airtableBaseId);
  const name = client.clientName || '';
  const toTick = [];
  const others = new Map();
  let total = 0; let already = 0;
  await base('Leads').select({ fields: ['Notes', 'Lead Has Replied'], pageSize: 100 }).eachPage((recs, next) => {
    for (const r of recs) {
      total++;
      const notes = r.get('Notes') || '';
      for (const s of sendersOf(linkedinLines(notes))) if (!isClient(s, name)) others.set(s, (others.get(s) || 0) + 1);
      if (r.get('Lead Has Replied')) { already++; continue; }
      if (leadHasReplied(notes, name)) toTick.push(r.id);
    }
    next();
  });
  const top = [...others.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([s, n]) => `${s} (${n})`).join(', ');
  console.log(`${client.clientId}: ${total} leads, ${already} already ticked, ${toTick.length} to tick. Name on record "${name}". Most frequent other-side senders: ${top || 'none'}`);
  if (APPLY) {
    for (let i = 0; i < toTick.length; i += 10) {
      await base('Leads').update(toTick.slice(i, i + 10).map((id) => ({ id, fields: { 'Lead Has Replied': true } })));
    }
    if (toTick.length) console.log(`  ticked ${toTick.length}`);
  }
  return toTick.length;
}

(async () => {
  const airtable = new Airtable({ apiKey: process.env.AIRTABLE_API_KEY });
  const clients = (await clientService.getAllClients())
    .filter((c) => c.airtableBaseId && (ONLY ? c.clientId === ONLY : String(c.status || '').toLowerCase() === 'active'));
  console.log(`${APPLY ? 'APPLYING' : 'DRY RUN'} - ${clients.length} client(s)`);
  let sum = 0;
  for (const c of clients) {
    try { sum += await runClient(airtable, c); } catch (e) { console.log(`${c.clientId}: FAILED - ${e.message}`); }
  }
  console.log(`${APPLY ? 'Ticked' : 'Would tick'} ${sum} lead(s) in all.`);
  process.exit(0);
})().catch((e) => { console.error(`FAILED - ${e.message}`); process.exit(1); });
