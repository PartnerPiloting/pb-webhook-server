// routes/wingguyFollowupsRoutes.js
// The Follow-Ups screen's API — the portal face of the Wingguy queue.
// Brick 2 of docs/FOLLOWUPS-SCREEN-PLAN.md (approved 2026-08-15).
//
// Modelled on routes/thanksForConnectingRoutes.js: same client identification (x-client-id from
// the portal), same server-side per-client gate (defence in depth — the tab is hidden when the
// gate is off, but the API refuses too), same process-level kill-switch env.
//
// THE RULE THAT MATTERS: this file contains NO queue logic and NO second write path. The queue is
// buildQueue() (the same call chat renders from), the story is the dossier store (the same rows
// chat serves), and every action is the same function the chat tools call. Two implementations of
// any of these is how the queue and the dossier came to contradict each other (the Vikas
// draft-contradiction, 2026-08-15).
//
// Endpoints (mounted at /api/followups):
//   GET  /status            public; { ok, enabled }
//   GET  /queue             the structured queue + who the live re-check hid and why
//   GET  /story             a person's dossier payload as JSON (+ staleness); refresh=1 queues a rebuild
//   POST /action            { name, email?, src?, action: drop|park|done, parkDate? }
//   POST /ask               { name, email?, linkedin?, messages:[{role,content}] } -> a short answer about that person

const express = require('express');
const { createLogger } = require('../utils/contextLogger');
const logger = createLogger({ runId: 'SYSTEM', clientId: 'SYSTEM', operation: 'followups_screen' });
const { getClientById } = require('../services/clientService');

function parseBoolFlag(val, defaultValue = false) {
  if (val === undefined || val === null || val === '') return defaultValue;
  const s = String(val).toLowerCase().trim();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

module.exports = function mountWingguyFollowups(app) {
  const router = express.Router();

  // Process-level kill-switch; the REAL rollout control is the per-client `Followup Brief` gate.
  const ENABLED = parseBoolFlag(process.env.ENABLE_FOLLOWUPS_SCREEN, true);
  logger.info(`[FollowupsScreen] Mounted. ENABLED=${ENABLED}`);

  // The tenant comes from the VERIFIED identity (portal token, assistant token
  // or dev key - authenticateUserWithTestMode below), never from a raw header
  // or query param: the queue is CRM material, and before 2026-08-25 anyone who
  // knew a client id could read it unauthenticated.
  function getClientId(req) {
    return req.client?.clientId || null;
  }

  // The screen's gate IS the feature's gate: `Followup Brief` = Yes turns on the overnight stores
  // this screen is a window onto (Guy's tab rule, 2026-08-15 — one switch, not two). A keyless
  // client with the flag on still sees the screen; the queue it shows will be empty with the
  // brief's stored "your Claude key isn't set up yet" reason, which is the message we WANT them
  // to meet (ae05af87).
  async function resolveGate(clientId) {
    if (!ENABLED || !clientId) return null;
    let client;
    try {
      client = await getClientById(clientId);
    } catch (e) {
      logger.warn(`followupsScreen: getClientById failed for ${clientId}: ${e?.message || e}`);
      return null;
    }
    if (!client || String(client.followupBrief || '').trim() !== 'Yes') return null;
    return { client };
  }

  // Everything below /status requires an authenticated identity - the same
  // portal-token middleware as the rest of the portal (assistant tokens
  // resolve to their client, dev key works for admin).
  const { authenticateUserWithTestMode } = require('../middleware/authMiddleware');

  // Public status (responds even if disabled / gate off)
  router.get('/status', (req, res) => {
    res.json({
      ok: true,
      enabled: ENABLED,
      env: process.env.NODE_ENV || 'development',
      commit: process.env.RENDER_GIT_COMMIT || 'local'
    });
  });

  // The queue, as data. Heavy draft bodies stay OUT of the list payload — the Draft button opens
  // the signed draft page, which serves the text itself (and is the page chat already links).
  router.get('/queue', authenticateUserWithTestMode, async (req, res) => {
    const clientId = getClientId(req);
    const gate = await resolveGate(clientId);
    if (!gate) return res.status(403).json({ error: 'feature_not_enabled' });
    try {
      const { buildQueue } = require('../services/wingguyMailMcp');
      const { draftUrl } = require('../services/wingguyDraftLink');
      const q = await buildQueue(clientId);
      const items = q.items.map((it) => ({
        name: it.name,
        recId: it.recId || null,
        email: it.email || null,
        linkedin: it.linkedin || null,
        src: it.src,                 // 'today' | 'backlog'
        kind: it.kind,               // 'drop' | 'draft' | 'park' | 'attention' | 'reopen'
        recommendation: it.recommendation || null, // advice headline ("I'd drop her — …"); the row leads with it
        whyLine: it.whyLine || '',
        jog: it.jog || '',
        quietDays: it.quietDays ?? null,
        lastDir: it.lastDir || null,   // 'you' | 'them' — whose message is the thread's last word (from the stored story)
        channel: it.channel || null,
        parkDate: it.parkDate || null,
        parkPassed: !!it.parkPassed,
        // "offered times have passed" (2026-09-11): computed in buildQueue from the stored story,
        // so chat's line and this tag never disagree.
        offeredTimesPassed: !!it.offeredTimesPassed,
        offeredTimes: it.offeredTimesPassed ? (it.offeredTimes || []) : [],
        offeredOn: it.offeredTimesPassed ? (it.offeredOn || null) : null,
        // "they said yes, nothing booked" (2026-09-14): the slot they picked and when — the row
        // shows a red tag; the fix is a booking, made from chat on the coach's go.
        unbooked: it.unbooked ? { slot: it.unbooked.slot || null, acceptedOn: it.unbooked.acceptedOn || null } : null,
        draftState: it.draftState,   // 'ready' | 'wg-angle' | 'pending' | 'error' | 'none' — honest by construction
        wgAngle: it.draftState === 'wg-angle' ? (it.wgAngle || null) : null,
        draftUrl: (it.draftState === 'ready' || it.draftState === 'wg-angle') ? draftUrl(clientId, it.name) : null,
        builtAt: it.builtAt || null,
      }));
      // The campaign picker on Today (23 Oct 2026): only a client running 2+ Linked Helper
      // campaigns gets the list and a campaignId on each row - nobody else pays for the read.
      let campaigns = null;
      const campaignsStartedMs = Date.now();
      try {
        const lhList = require('../services/lhCampaignList');
        const live = (await lhList.listCampaigns(clientId)).campaigns.filter((c) => c.live);
        if (live.length > 1) {
          // Names for the picker. The rows say which campaign each person came from (the one that sent
          // them to Wingguy), which the screen uses to build its choices.
          campaigns = live.map((c) => ({ id: c.id, name: c.name, paused: c.paused }));
          const clientService = require('../services/clientService');
          const client = await clientService.getClientById(clientId);
          if (client && client.airtableBaseId) await lhList.attachLeadCampaigns(clientService.getClientBase(client.airtableBaseId), items);
        }
      } catch (e) {
        logger.warn(`followupsScreen: campaign picker data not read for ${clientId}: ${e?.message || e}`);
      }
      // Rides beside buildQueue's own [queue-timing] line - this step runs after it, for the screen only.
      if (Date.now() - campaignsStartedMs > 3000) console.log(`[queue-timing] ${clientId} screen campaign picker=${Date.now() - campaignsStartedMs}ms`);
      // Tell the screen when Claude-prepared parts (overnight brief, stories,
      // drafts) can't run for this client: no stored key + no managed plan =
      // blocked by the one-door rule, never billed to the platform key. Without
      // this the screen just looks mysteriously unprepared.
      let keyNotice = null;
      try {
        const { resolveClientAnthropic } = require('../config/anthropicClient');
        const lane = resolveClientAnthropic(gate.client);
        if (lane.lane === 'none-blocked') keyNotice = lane.message;
      } catch (_) { /* notice is best-effort */ }
      // The key exists but Anthropic refused it last night (out of credit, or revoked) - the
      // overnight run stopped and recorded why. Without this the rows just look unprepared and
      // nobody knows the fix is a top-up (Ashley Knowles, 7 Oct 2026).
      if (!keyNotice) {
        try {
          const fb = require('../services/wingguyFollowupBrief');
          keyNotice = fb.briefKeyNotice(await fb.getBrief(clientId));
        } catch (_) { /* notice is best-effort */ }
      }

      res.json({
        ok: true,
        count: items.length,
        keyNotice,
        items,
        // WHO the live re-check hid and why — the aggregate-only version made a vanished
        // top-of-queue person unexplainable (Kay Ridge, 2026-08-15). The screen shows these
        // behind a "N already handled" chip.
        hidden: {
          counts: {
            messaged: q.suppressed.messaged,
            booked: q.suppressed.booked,
            ceased: q.suppressed.ceased,
            parked: q.suppressed.parked,
            dismissed: q.dismissedCount,
          },
          items: q.suppressed.items,
        },
        briefPreparedAt: q.briefPreparedAt,
        backlogCreatedAt: q.backlogCreatedAt,
        // Coached clients whose extension updater has gone quiet (3+ days) or errored - the same
        // lines chat leads with. Empty for a client who coaches nobody.
        fleetAlerts: q.fleetAlerts || [],
        // The Reconnect list (services/reconnectQueue.js) - null when the client's switch is off.
        reconnect: q.reconnect || null,
        // [{id, name, paused}] when the client runs 2+ campaigns, else null (no picker).
        campaigns,
      });
    } catch (e) {
      logger.error(`followupsScreen: queue error for ${clientId}: ${e?.message || e}`);
      res.status(500).json({ error: 'queue_failed', details: e?.message || String(e) });
    }
  });

  // The story so far — the dossier payload, verbatim from the store (it is already JSON).
  // Staleness: the dossier's built_at vs the newest LinkedIn line in the lead's Notes — one cheap
  // Airtable read. Deliberately LinkedIn-only for now: the email side would cost a mailbox read
  // per expand, and the overnight rebuild (fingerprint-checked) covers it within a day.
  // refresh=1 queues the standard dossier pass in the background (rebuilds ONLY people whose
  // thread changed, on the client's own key) — the screen re-polls builtAt to see it land.
  router.get('/story', authenticateUserWithTestMode, async (req, res) => {
    const clientId = getClientId(req);
    const gate = await resolveGate(clientId);
    if (!gate) return res.status(403).json({ error: 'feature_not_enabled' });
    const name = String(req.query.name || '').trim();
    const email = String(req.query.email || '').trim().toLowerCase();
    if (!name && !email) return res.status(400).json({ error: 'name_or_email_required' });
    try {
      const dossier = require('../services/wingguyDossier');
      if (parseBoolFlag(req.query.refresh)) {
        // Fire-and-forget, same shape as chat's wingguy_prepare_brief background rebuild.
        setImmediate(() => dossier.prepareDossiers(clientId)
          .then((r) => logger.info(`followupsScreen: refresh dossiers for ${clientId}: ${JSON.stringify(r)}`))
          .catch((e) => logger.warn(`followupsScreen: refresh dossiers failed for ${clientId}: ${e?.message || e}`)));
      }
      // Same lookup order as chat's wingguy_dossier: keyed row, name match, live CRM fallback.
      let row = null;
      if (email || name) row = await dossier.getDossierRow(clientId, (email || name).toLowerCase());
      if (!row && name) row = await dossier.findDossierByName(clientId, name);
      if (!row) {
        const live = await dossier.buildLiveMiniDossier(clientId, { name, email });
        if (live && live.multiple) return res.status(300).json({ error: 'multiple_matches', candidates: live.multiple });
        if (live && live.payload) return res.json({ ok: true, source: 'live-mini', builtAt: live.payload.builtAt || null, stale: false, story: live.payload });
        return res.status(404).json({ error: 'not_found' });
      }
      const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
      // Staleness check — best-effort; a failure serves the story unmarked rather than not at all.
      let stale = false;
      try {
        const clientService = require('../services/clientService');
        const { parseLinkedInLast } = require('../services/wingguyMailMcp');
        const coach = gate.client;
        if (coach.airtableBaseId && (payload.email || email || name)) {
          const base = clientService.getClientBase(coach.airtableBaseId);
          const esc = (s) => String(s).replace(/"/g, '\\"');
          const formula = (payload.email || email)
            ? `LOWER({Email}) = "${esc(String(payload.email || email).toLowerCase())}"`
            : `FIND(LOWER("${esc(name)}"), LOWER({First Name} & " " & {Last Name})) > 0`;
          const recs = await base('Leads').select({ filterByFormula: formula, fields: ['First Name', 'Last Name', 'Notes'], maxRecords: 1 }).all();
          if (recs.length) {
            const last = parseLinkedInLast(recs[0].fields['Notes'], { first: recs[0].fields['First Name'], last: recs[0].fields['Last Name'] }, { name: coach.clientName });
            if (last && last.ms && row.built_at && last.ms > new Date(row.built_at).getTime()) stale = true;
          }
        }
      } catch (e) { logger.warn(`followupsScreen: staleness check skipped: ${e?.message || e}`); }
      res.json({ ok: true, source: 'store', builtAt: row.built_at, stale, refreshing: parseBoolFlag(req.query.refresh), story: payload });
    } catch (e) {
      logger.error(`followupsScreen: story error for ${clientId}: ${e?.message || e}`);
      res.status(500).json({ error: 'story_failed', details: e?.message || String(e) });
    }
  });

  // Actions — the same three levers chat has, through the same functions. Nothing here sends
  // a message; Draft is a link (the signed draft page), not an endpoint.
  router.post('/action', authenticateUserWithTestMode, async (req, res) => {
    const clientId = getClientId(req);
    const gate = await resolveGate(clientId);
    if (!gate) return res.status(403).json({ error: 'feature_not_enabled' });
    const { name, email, src, action, parkDate } = req.body || {};
    if (!name && !email) return res.status(400).json({ error: 'name_or_email_required' });
    // One line per action with how long each leg took, WARN when any leg or the whole thing passes
    // five seconds. A Weekly click took 88 s on 29 Oct 2026 and the log showed nothing between
    // "found client" and the reply, so there was no way to tell which leg (Airtable lookup, tag
    // write, Postgres) had stalled.
    const t0 = Date.now();
    const legs = [];
    const timed = async (leg, fn) => { const s = Date.now(); try { return await fn(); } finally { legs.push(`${leg} ${Date.now() - s}ms`); } };
    res.on('finish', () => {
      const total = Date.now() - t0;
      const slow = total > 5000 || legs.some((l) => Number(l.match(/ (\d+)ms$/)?.[1]) > 5000);
      const line = `followupsScreen: ${action} ${name || email} for ${clientId} -> ${res.statusCode} in ${total}ms (${legs.join(', ') || 'no legs'})`;
      if (slow) logger.warn(`${line} - SLOW`); else logger.info(line);
    });
    try {
      const mcp = require('../services/wingguyMailMcp');
      const backlog = require('../services/wingguyBacklogAudit');
      const dismissed = require('../services/wingguyFollowupsDismissed');
      // The chat tool functions aren't exported individually — dispatch through the same
      // TOOL_DEFS table chat uses, unwrapped ({ text, isError } straight from the tool).
      const call = (tool, args) => {
        const def = mcp.TOOL_DEFS.find((d) => d.name === tool);
        if (!def) throw new Error(`tool ${tool} not found`);
        return timed(tool.replace(/^wingguy_/, ''), () => def.run(args || {}, clientId));
      };

      if (action === 'drop') {
        // BOTH stores, always: the cease flag for the engine, done for the backlog worklist. A
        // cease alone left the person sitting on the backlog (Fault A, the Farhad/Tracey case).
        const r = await call('wingguy_cease_followups', { lead_email: email || undefined, lead_name: name || undefined, cease: true });
        if (r && r.isError) return res.status(400).json({ error: 'drop_failed', details: r.text });
        if (r && /More than one lead matches/i.test(String(r.text || ''))) return res.status(409).json({ error: 'ambiguous_lead', details: r.text });
        try { if (name) await timed('backlog', () => backlog.markItem(clientId, name, 'done')); } catch (_) { /* no backlog row is fine */ }
        return res.json({ ok: true, action: 'drop', detail: r ? r.text : null });
      }

      if (action === 'park') {
        const d = String(parkDate || '').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return res.status(400).json({ error: 'park_date_required', details: 'parkDate must be YYYY-MM-DD — the screen resolves "1 month"/"new year" itself.' });
        const r = await call('wingguy_set_reconnect', { lead_email: email || undefined, lead_name: name || undefined, reconnect_on: d });
        if (r && r.isError) return res.status(400).json({ error: 'park_failed', details: r.text });
        if (r && /More than one lead matches/i.test(String(r.text || ''))) return res.status(409).json({ error: 'ambiguous_lead', details: r.text });
        return res.json({ ok: true, action: 'park', parkDate: d, detail: r ? r.text : null });
      }

      if (action === 'done') {
        // Backlog rows have a real done state; today rows get the shared dismissed store (both
        // filtered inside buildQueue, so chat agrees). When src is unknown, try backlog first and
        // fall through — marking both for a person in both stores is harmless and self-consistent.
        let backlogDone = null;
        if (src !== 'today' && name) {
          try { backlogDone = await timed('backlog', () => backlog.markItem(clientId, name, 'done')); } catch (_) { backlogDone = null; }
        }
        if (src === 'today' || !backlogDone) await timed('dismiss', () => dismissed.dismiss(clientId, name || email));
        return res.json({ ok: true, action: 'done' });
      }

      if (action === 'weekly') {
        // Onto "Network building, rethought" (services/listEditions.js, Guy 26 Oct 2026): the weekly
        // email becomes the touch, so they come off the chase list too; a reply still surfaces them.
        const list = require('../services/listEditions');
        const r = await timed('weekly-list', () => list.addToList(clientId, { email: email || '', name: name || '' }));
        if (!r.ok) return res.status(r.ambiguous ? 409 : 400).json({ error: r.ambiguous ? 'ambiguous_lead' : 'weekly_failed', details: r.text });
        let backlogDone = null;
        if (src !== 'today' && name) { try { backlogDone = await timed('backlog', () => backlog.markItem(clientId, name, 'done')); } catch (_) { backlogDone = null; } }
        if (src === 'today' || !backlogDone) await timed('dismiss', () => dismissed.dismiss(clientId, name || email));
        return res.json({ ok: true, action: 'weekly', detail: r.text, noEmail: !!r.noEmail });
      }

      return res.status(400).json({ error: 'invalid_action', allowed: ['drop', 'park', 'done', 'weekly'] });
    } catch (e) {
      logger.error(`followupsScreen: action error for ${clientId}: ${e?.message || e}`);
      res.status(500).json({ error: 'action_failed', details: e?.message || String(e) });
    }
  });

  // Reconnect list (docs/RECONNECT-BUILD-PLAN.md, brick 4). One click per person: done | skip (90
  // days) | never (= Drop: sets Cease FUP) | disconnect (onto the Potential disconnects list).
  router.post('/reconnect-action', authenticateUserWithTestMode, async (req, res) => {
    const clientId = getClientId(req);
    const gate = await resolveGate(clientId);
    if (!gate) return res.status(403).json({ error: 'feature_not_enabled' });
    const { key, action } = req.body || {};
    try {
      if (action === 'weekly') {
        // Onto the weekly list (services/listEditions.js), then off today's Reconnect list as done.
        const rq = require('../services/reconnectQueue');
        const who = await rq.personFor(clientId, key);
        if (!who || !who.leadRecId) return res.status(400).json({ error: 'not_a_lead', details: 'They are not in your leads yet, so there is no email to send to.' });
        const w = await require('../services/listEditions').addToList(clientId, { leadRecId: who.leadRecId, name: who.name });
        if (!w.ok) return res.status(400).json({ error: 'weekly_failed', details: w.text });
        const d = await rq.reconnectAction(clientId, key, 'done');
        return res.json({ ...d, action: 'weekly', detail: w.text, noEmail: !!w.noEmail });
      }
      const r = await require('../services/reconnectQueue').reconnectAction(clientId, key, action);
      if (!r.ok) return res.status(400).json({ error: r.error, allowed: ['done', 'skip', 'never', 'disconnect'] });
      return res.json(r);
    } catch (e) {
      logger.error(`followupsScreen: reconnect action error for ${clientId}: ${e?.message || e}`);
      res.status(500).json({ error: 'action_failed', details: e?.message || String(e) });
    }
  });

  // "Show more": adds the next few people to today's portion and returns the list. It rebuilds the
  // queue because who is still on the live list decides who may be on this one.
  router.post('/reconnect-more', authenticateUserWithTestMode, async (req, res) => {
    const clientId = getClientId(req);
    const gate = await resolveGate(clientId);
    if (!gate) return res.status(403).json({ error: 'feature_not_enabled' });
    try {
      const rq = require('../services/reconnectQueue');
      const q = await require('../services/wingguyMailMcp').buildQueue(clientId, { reconnectMore: rq.MORE_STEP });
      return res.json({ ok: true, reconnect: q.reconnect || null });
    } catch (e) {
      logger.error(`followupsScreen: reconnect more error for ${clientId}: ${e?.message || e}`);
      res.status(500).json({ error: 'more_failed', details: e?.message || String(e) });
    }
  });

  // Bring your connections in from a search (docs/CONNECTIONS-SEARCH-BUILD-PLAN.md) - the box in
  // the Reconnect section. GET = their searches + whether it is switched on for them; POST saves one
  // ({ url, reason, shareLink }) through the same door as the chat tool (services/connectionSearches).
  router.get('/connection-searches', authenticateUserWithTestMode, async (req, res) => {
    const clientId = getClientId(req);
    const gate = await resolveGate(clientId);
    if (!gate) return res.status(403).json({ error: 'feature_not_enabled' });
    try {
      const cs = require('../services/connectionSearches');
      const enabled = cs.enabledFor(clientId);
      const searches = enabled ? await cs.listFor(clientId, { limit: 5 }) : [];
      return res.json({ ok: true, enabled, searches: searches.map((s) => ({ ...s, words: cs.describeSearch(s) })) });
    } catch (e) {
      logger.error(`followupsScreen: connection searches error for ${clientId}: ${e?.message || e}`);
      res.status(500).json({ error: 'searches_failed', details: e?.message || String(e) });
    }
  });

  router.post('/connection-search', authenticateUserWithTestMode, async (req, res) => {
    const clientId = getClientId(req);
    const gate = await resolveGate(clientId);
    if (!gate) return res.status(403).json({ error: 'feature_not_enabled' });
    try {
      const client = await require('../services/clientService').getClientById(clientId);
      if (!client) return res.status(404).json({ error: 'no_client' });
      const { url, reason, shareLink } = req.body || {};
      const r = await require('../services/connectionSearches').requestSearch({ client, url, reason, shareLink, requestedBy: 'portal' });
      return res.status(r.ok ? 200 : 400).json(r);
    } catch (e) {
      logger.error(`followupsScreen: connection search error for ${clientId}: ${e?.message || e}`);
      res.status(500).json({ error: 'search_failed', details: e?.message || String(e) });
    }
  });

  // Potential disconnects (docs/RECONNECT-BUILD-PLAN.md, brick 5): the client's own flags plus
  // system suggestions, and the people already approved. Nothing here removes anyone from LinkedIn.
  router.get('/disconnects', authenticateUserWithTestMode, async (req, res) => {
    const clientId = getClientId(req);
    const gate = await resolveGate(clientId);
    if (!gate) return res.status(403).json({ error: 'feature_not_enabled' });
    try {
      const d = await require('../services/reconnectDisconnects').buildDisconnects(clientId);
      return res.json({ ok: true, ...d });
    } catch (e) {
      logger.error(`followupsScreen: disconnects error for ${clientId}: ${e?.message || e}`);
      res.status(500).json({ error: 'disconnects_failed', details: e?.message || String(e) });
    }
  });

  // approve (keys) | keep (keys) | removed (clears the approved list once the client has acted on it).
  router.post('/disconnect-action', authenticateUserWithTestMode, async (req, res) => {
    const clientId = getClientId(req);
    const gate = await resolveGate(clientId);
    if (!gate) return res.status(403).json({ error: 'feature_not_enabled' });
    const { action, keys } = req.body || {};
    try {
      const r = await require('../services/reconnectDisconnects').disconnectAction(clientId, action, keys);
      if (!r.ok) return res.status(400).json({ error: r.error, allowed: ['approve', 'keep', 'removed'] });
      return res.json(r);
    } catch (e) {
      logger.error(`followupsScreen: disconnect action error for ${clientId}: ${e?.message || e}`);
      res.status(500).json({ error: 'action_failed', details: e?.message || String(e) });
    }
  });

  // The Ask box (2026-09-11): a question about ONE person, answered in a few sentences from the
  // stored story plus live calendar/mailbox reads through the shared tool functions. Its only
  // write is an unsent mailbox draft; a park comes back as a PROPOSAL (reply.proposal, and a
  // ```park fence the screen draws as a confirm card) - the click lands on /action above, the
  // same door as the row's Park button. Runs on the tenant's own key lane; a blocked lane returns
  // 402 with the standard "key isn't set up" message.
  router.post('/ask', authenticateUserWithTestMode, async (req, res) => {
    const clientId = getClientId(req);
    const gate = await resolveGate(clientId);
    if (!gate) return res.status(403).json({ error: 'feature_not_enabled' });
    const { name, email, linkedin, messages } = req.body || {};
    if (!name && !email) return res.status(400).json({ error: 'name_or_email_required' });
    if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ error: 'question_required' });
    try {
      const { answerAboutPerson } = require('../services/wingguyFollowupsAsk');
      const r = await answerAboutPerson({ coach: gate.client, person: { name, email, linkedin }, messages });
      if (!r.ok) {
        if (r.blocked) return res.status(402).json({ error: 'key_not_set_up', details: r.error });
        if (r.keyError) return res.status(402).json({ error: 'key_error', details: r.error });
        return res.status(400).json({ error: 'ask_failed', details: r.error });
      }
      res.json({ ok: true, reply: r.reply, sources: r.sources, model: r.model, ...(r.proposal ? { proposal: r.proposal } : {}) });
    } catch (e) {
      logger.error(`followupsScreen: ask error for ${clientId}: ${e?.message || e}`);
      res.status(500).json({ error: 'ask_failed', details: e?.message || String(e) });
    }
  });

  app.use('/api/followups', router);
};
