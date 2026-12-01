/**
 * Invite log - every calendar invite Wingguy sends (or moves), who it went to and when.
 *
 * Why (Ciaran Finnegan, 1 Dec 2026): the panel booked Ciaran at ciaran@riskscope-consulting.com, the
 * address on his record. Ten seconds later Gmail bounced a copy to ciaran@counterthreat.co - an
 * address that was never on the invite. riskscope runs on Google Workspace, counterthreat.co no
 * longer exists: Google sent the invite notice to his Google account's old MAIN address. The bounce
 * watch then told Guy "check the address - a word stuck to the front", which was wrong advice: the
 * address was right. This log lets the bounce watch see that an invite went to someone else a few
 * minutes before, and say what really happened.
 *
 * Writes are fire-and-forget: a failed log line must never fail a booking.
 */

const { getPool } = require('./recallWebhookDb');

let ensured = false;

async function ensureTable(pool) {
  if (ensured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wingguy_invites_sent (
      id BIGSERIAL PRIMARY KEY,
      coach_client_id TEXT NOT NULL,
      event_id TEXT,
      guest_email TEXT NOT NULL,
      guest_name TEXT,
      kind TEXT NOT NULL DEFAULT 'booked',
      sent_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS wingguy_invites_sent_coach_at ON wingguy_invites_sent (coach_client_id, sent_at);
  `);
  ensured = true;
}

/** Note an invite that just went out. Never throws. */
async function recordInvite(clientId, { eventId, guestEmail, guestName, kind } = {}, deps = {}) {
  try {
    const pool = deps.pool || getPool();
    if (!pool || !clientId || !guestEmail) return;
    await ensureTable(pool);
    await pool.query(
      'INSERT INTO wingguy_invites_sent (coach_client_id, event_id, guest_email, guest_name, kind) VALUES ($1, $2, $3, $4, $5)',
      [clientId, eventId || null, String(guestEmail).trim().toLowerCase(), guestName || null, kind || 'booked'],
    );
  } catch (e) {
    console.warn(`[inviteLog] could not record invite for ${clientId}: ${e.message}`);
  }
}

/** Invites sent for this coach between fromMs and toMs, newest first. Never throws. */
async function invitesBetween(clientId, fromMs, toMs, deps = {}) {
  try {
    const pool = deps.pool || getPool();
    if (!pool) return [];
    await ensureTable(pool);
    const r = await pool.query(
      `SELECT event_id, guest_email, guest_name, kind, sent_at FROM wingguy_invites_sent
       WHERE coach_client_id = $1 AND sent_at BETWEEN $2 AND $3 ORDER BY sent_at DESC LIMIT 20`,
      [clientId, new Date(fromMs).toISOString(), new Date(toMs).toISOString()],
    );
    return r.rows || [];
  } catch (e) {
    console.warn(`[inviteLog] lookup failed for ${clientId}: ${e.message}`);
    return [];
  }
}

module.exports = { recordInvite, invitesBetween };
