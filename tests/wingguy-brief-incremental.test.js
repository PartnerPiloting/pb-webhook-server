/**
 * Tests for the incremental full-list brief (services/wingguyFollowupBrief.js, 2026-08-24):
 * entrySig() fingerprinting + canReuseEntry() reuse decision + refreshEntry() carry-forward.
 * The invariant under test: a stored story is reused ONLY when nothing happened (same tier, same
 * last-message dates, same reconnect stamp) AND it is fresh enough AND its draft work finished.
 * Pure functions — no Airtable, no network, no LLM. ⚠ Synthetic content only.
 *
 * Run: node tests/wingguy-brief-incremental.test.js
 */
const assert = require('assert');

let failures = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (e) { failures++; console.error(`  ✗ ${name}\n    ${e.message}`); }
};

const { entrySig, canReuseEntry, callNowFor, refreshEntry, briefKeyNotice, REFRESH_DAYS, DRAFT_VERSION, DRAFT_SYSTEM_PREFIX } = require('../services/wingguyFollowupBrief');

const MS_DAY = 86400000;
const nowMs = Date.UTC(2026, 7, 24, 4, 0, 0); // 2026-08-24
const OUT = nowMs - 30 * MS_DAY;
const item = (over = {}) => ({
  tier: 'cadence',
  signals: { lastInboundMs: 0, lastOutboundMs: OUT },
  lead: { first: 'Sarah', last: 'Example', email: 'sarah@example.com', reconnectOn: null, linkedinUrl: 'https://linkedin.com/in/sarah' },
  why: 'you messaged last, 30d silent',
  gated: false,
  ...over,
});
const freshPrev = (over = {}) => ({
  sig: entrySig(item()),
  builtAt: new Date(nowMs - 2 * MS_DAY).toISOString(),
  name: 'Sarah Example', email: 'sarah@example.com', linkedin: 'https://linkedin.com/in/sarah',
  tier: 'cadence', engineWhy: 'you messaged last, 28d silent', gated: false,
  verdict: 'draft', whyLine: 'thread went quiet after her question', jog: 'runs a design studio',
  draftText: 'Hi Sarah…', draftHtml: '<p>Hi Sarah…</p>', draftError: null, draftPending: false, draftV: DRAFT_VERSION,
  ...over,
});

(async () => {
  console.log('entrySig()');
  await check('same facts → same sig (deterministic)', () => {
    assert.strictEqual(entrySig(item()), entrySig(item()));
  });
  await check('a new outbound message → different sig', () => {
    const moved = item({ signals: { lastInboundMs: 0, lastOutboundMs: OUT + 5 * MS_DAY } });
    assert.notStrictEqual(entrySig(item()), entrySig(moved));
  });
  await check('tier change → different sig', () => {
    assert.notStrictEqual(entrySig(item()), entrySig(item({ tier: 'reply' })));
  });
  await check('reconnect stamp appearing → different sig', () => {
    const stamped = item(); stamped.lead = { ...stamped.lead, reconnectOn: '2026-09-15' };
    assert.notStrictEqual(entrySig(item()), entrySig(stamped));
  });

  console.log('canReuseEntry()');
  await check('a story whose triage failed is never reused (flagged, or a bare pre-flag row)', () => {
    assert.strictEqual(canReuseEntry(freshPrev({ triageFailed: true }), entrySig(item()), nowMs), false);
    assert.strictEqual(canReuseEntry(freshPrev({ verdict: 'attention', recommendation: null, jog: '' }), entrySig(item()), nowMs), false);
    // a real attention verdict carries advice, so it still reuses
    assert.strictEqual(canReuseEntry(freshPrev({ verdict: 'attention', recommendation: 'Needs your call - she asked about pricing.' }), entrySig(item()), nowMs), true);
  });

  await check('briefKeyNotice: out of credit and revoked each get the fix; anything else is silent', () => {
    const credit = briefKeyNotice({ status: 'error', error: 'Anthropic key rejected (billing): this client\'s stored Anthropic key is over its spend limit / out of credit.' });
    assert.ok(/out of credit/.test(credit) && /refresh my follow-ups/.test(credit));
    const revoked = briefKeyNotice({ status: 'error', error: 'Anthropic key rejected (revoked): this client\'s stored Anthropic key is revoked or invalid.' });
    assert.ok(/revoked or invalid/.test(revoked) && /new key/.test(revoked));
    assert.strictEqual(briefKeyNotice({ status: 'error', error: 'Airtable timed out' }), null);
    assert.strictEqual(briefKeyNotice({ status: 'ready', error: null }), null);
    assert.strictEqual(briefKeyNotice(null), null);
  });

  await check('stored email draft from before the current drafting rules → re-prepped', () => {
    assert.strictEqual(canReuseEntry(freshPrev({ draftV: undefined }), entrySig(item()), nowMs), false);
  });
  await check('entry with no email draft is not touched by a drafting-rules bump', () => {
    assert.strictEqual(canReuseEntry(freshPrev({ draftHtml: null, draftText: null, draftV: undefined }), entrySig(item()), nowMs), true);
  });
  await check('drafter is told lapsed times are dead', () => {
    assert.ok(/PAST TIMES ARE DEAD/.test(DRAFT_SYSTEM_PREFIX));
  });
  await check('unchanged + fresh + finished → reused', () => {
    assert.strictEqual(canReuseEntry(freshPrev(), entrySig(item()), nowMs), true);
  });
  await check('no previous entry → prep', () => {
    assert.strictEqual(canReuseEntry(undefined, entrySig(item()), nowMs), false);
  });
  // The Mark Ho case (12 Dec 2026): line written minutes before the dossier learned of the call,
  // then reused night after night because the quiet thread never changed the signature.
  await check('dossier now knows a call the line was written without → prep', () => {
    assert.strictEqual(canReuseEntry(freshPrev({ callSeen: '' }), entrySig(item()), nowMs, '2026-08-20'), false);
  });
  await check('line from before callSeen existed + a call on record → prep once', () => {
    assert.strictEqual(canReuseEntry(freshPrev(), entrySig(item()), nowMs, '2026-08-20'), false);
  });
  await check('line already saw the newest call → reused', () => {
    assert.strictEqual(canReuseEntry(freshPrev({ callSeen: '2026-08-20' }), entrySig(item()), nowMs, '2026-08-20'), true);
  });
  await check('a newer call than the one the line saw → prep', () => {
    assert.strictEqual(canReuseEntry(freshPrev({ callSeen: '2026-08-01' }), entrySig(item()), nowMs, '2026-08-20'), false);
  });
  await check('no call on record (or store unreadable) → reuse as before', () => {
    assert.strictEqual(canReuseEntry(freshPrev(), entrySig(item()), nowMs, ''), true);
    assert.strictEqual(canReuseEntry(freshPrev(), entrySig(item()), nowMs, undefined), true);
  });
  await check('callNowFor: key first, then full name, else none', () => {
    const calls = { byKey: new Map([['sarah@example.com', '2026-08-20']]), byName: new Map([['sarah example', '2026-07-01'], ['tom other', '2026-06-01']]) };
    assert.strictEqual(callNowFor(calls, item({ key: 'sarah@example.com' })), '2026-08-20');
    assert.strictEqual(callNowFor(calls, item({ key: 'nokey@example.com' })), '2026-07-01');
    assert.strictEqual(callNowFor(calls, item({ key: 'x', lead: { first: 'Nobody', last: 'Here' } })), '');
    assert.strictEqual(callNowFor(undefined, item({ key: 'x' })), '');
  });
  await check('reused entry carries callSeen forward (no rewrite loop)', () => {
    const kept = refreshEntry(freshPrev({ callSeen: '2026-08-20' }), item());
    assert.strictEqual(kept.callSeen, '2026-08-20');
  });
  await check('signature changed (something happened) → prep', () => {
    const moved = item({ signals: { lastInboundMs: nowMs - MS_DAY, lastOutboundMs: OUT } });
    assert.strictEqual(canReuseEntry(freshPrev(), entrySig(moved), nowMs), false);
  });
  await check(`older than REFRESH_DAYS (${REFRESH_DAYS}) → re-prep even when unchanged`, () => {
    const old = freshPrev({ builtAt: new Date(nowMs - (REFRESH_DAYS + 1) * MS_DAY).toISOString() });
    assert.strictEqual(canReuseEntry(old, entrySig(item()), nowMs), false);
  });
  await check('previous draft FAILED → retry, not reuse', () => {
    assert.strictEqual(canReuseEntry(freshPrev({ draftError: 'model kept writing times' }), entrySig(item()), nowMs), false);
  });
  await check('previous draft DEFERRED by the cap → retry, not reuse', () => {
    assert.strictEqual(canReuseEntry(freshPrev({ draftPending: true }), entrySig(item()), nowMs), false);
  });
  await check('missing builtAt (pre-incremental payload) → prep', () => {
    assert.strictEqual(canReuseEntry(freshPrev({ builtAt: null }), entrySig(item()), nowMs), false);
  });

  console.log('refreshEntry()');
  await check('mechanical fields refresh, expensive fields survive', () => {
    const tonight = item({ why: 'you messaged last, 30d silent' });
    const e = refreshEntry(freshPrev({ engineWhy: 'you messaged last, 28d silent' }), tonight);
    assert.strictEqual(e.engineWhy, 'you messaged last, 30d silent'); // days ticked
    assert.strictEqual(e.draftText, 'Hi Sarah…');                     // expensive work kept
    assert.strictEqual(e.jog, 'runs a design studio');
    assert.strictEqual(e.builtAt, freshPrev().builtAt);               // age keeps accruing toward REFRESH_DAYS
  });

  console.log(failures ? `\n${failures} FAILED` : '\nAll passed.');
  process.exit(failures ? 1 : 0);
})();
