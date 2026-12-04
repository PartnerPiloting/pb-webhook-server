// routes/clientEmailRoutes.js
//
// The coach's Client emails page in the portal (Guy, 4 Dec 2026: "would you have a list of all the
// emails we've written and how you're thinking about currently scheduling them ... and give me the
// ability to change that order if I want to?"). The queue itself is services/clientEmailQueue.js;
// this is only the page's door to it. Coach only, same auth as the Scheduled page.
//
// The page can look, reorder, hold, put one next, test, start and stop. It cannot write or change
// an email's words - those are files in content/client-emails, changed in chat and approved by Guy.
//
//   GET  /               next slot, the slots after it, every email on file, what has gone
//   GET  /:slug          one email as a client sees it
//   POST /:slug/next     it goes at the next slot to everyone who has not had it
//   POST /:slug/hold | release
//   POST /:slug/move     {position} - its place among the any-time emails (1 = first)
//   POST /test           the next slot's emails to Guy only
//   POST /start | /stop

const express = require('express');
const { authenticateUserWithTestMode } = require('../middleware/authMiddleware');
const queue = require('../services/clientEmailQueue');

const router = express.Router();
const parseJson = express.json({ limit: '100kb' });

function coachOnly(req, res, next) {
  const coach = (process.env.RECALL_COACH_CLIENT_ID || 'Guy-Wilson').trim();
  if (!req.client || req.assistant || req.client.clientId !== coach) return res.status(403).json({ success: false, error: 'Coach access only' });
  return next();
}
const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (e) { res.status(500).json({ success: false, error: e.message, message: e.message }); }
};
const ok = (res, message) => res.json({ success: true, message });
const no = (res, message) => res.status(400).json({ success: false, message });

/** The email a slug names, or null - nothing is ever queued for a slug that is not a file. */
function emailFor(slug) { return queue.loadEmails().emails.find((e) => e.slug === slug) || null; }

router.use(authenticateUserWithTestMode, coachOnly);

router.get('/', wrap(async (req, res) => res.json({ success: true, ...(await queue.forPage(req.client.clientId)) })));

router.post('/test', wrap(async (req, res) => {
  const r = await queue.testSend(req.client.clientId);
  return r.ok ? ok(res, r.text) : no(res, r.text);
}));
router.post('/start', wrap(async (req, res) => {
  const next = await queue.start();
  ok(res, `Started. The first emails go ${next.day} ${next.dateStr} at 2pm Brisbane, then every Wednesday and Saturday.`);
}));
router.post('/stop', wrap(async (req, res) => { await queue.stop(); ok(res, 'Stopped. Nothing more goes to clients from here until you start it again.'); }));

router.get('/:slug', wrap(async (req, res) => {
  const p = await queue.preview(req.params.slug);
  if (!p) return res.status(404).json({ success: false, error: 'Not found' });
  res.json({ success: true, email: p });
}));

router.post('/:slug/next', wrap(async (req, res) => {
  const e = emailFor(req.params.slug);
  if (!e) return no(res, 'That email is not on file.');
  if (!e.approved) return no(res, 'That one is not approved yet, so it cannot go.');
  if (e.importance === 'news') return no(res, 'News goes on its own day - it never takes a slot.');
  await queue.putNext(e.slug);
  ok(res, `"${e.subject}" goes at the next slot to every client who has not had it.`);
}));
router.post('/:slug/hold', wrap(async (req, res) => {
  const e = emailFor(req.params.slug);
  if (!e) return no(res, 'That email is not on file.');
  await queue.hold(e.slug);
  ok(res, `"${e.subject}" is on hold. It goes to nobody until you release it.`);
}));
router.post('/:slug/release', wrap(async (req, res) => {
  const e = emailFor(req.params.slug);
  if (!e) return no(res, 'That email is not on file.');
  await queue.release(e.slug);
  ok(res, `"${e.subject}" is back in the queue.`);
}));
router.post('/:slug/move', parseJson, wrap(async (req, res) => {
  const e = emailFor(req.params.slug);
  if (!e) return no(res, 'That email is not on file.');
  if (e.importance !== 'any-time') return no(res, 'Only the any-time emails are moved here. The essentials keep the order you agreed - ask in chat to change it.');
  const n = Number(req.body && req.body.position);
  if (!Number.isInteger(n) || n < 1) return no(res, 'Which place? 1 is first.');
  const all = queue.loadEmails().emails.filter((x) => x.importance === 'any-time' && x.approved).map((x) => x.slug);
  await queue.moveTo(e.slug, n, all);
  ok(res, `"${e.subject}" is now number ${Math.min(n, all.length)} in the queue.`);
}));

module.exports = router;
