/**
 * utils/leadReplied.js - has this person ever written back on LinkedIn?
 *
 * WHY (Rick Wong, 1 Dec 2026): "can I export just the leads I've had conversations with?" The
 * {Lead Has Replied} tick was in every client base and in the CSV export, but nothing ever set it,
 * so it was blank for everyone. This is the one test of it, used in three places:
 *   - when the extension saves a LinkedIn thread (linkedinRoutesWithAuth.js, /leads/:id/notes)
 *   - when Linked Helper sends a message in (services/lhMessageNotes.js)
 *   - the one-off fill for every client's existing leads (scripts/backfill-lead-replied.js)
 * and read by the "They've replied" choice on Lead Search, which the CSV export follows.
 *
 * THE TEST: a message line in the LinkedIn (or Sales Navigator) section of Notes whose sender is
 * not the client. Lines are "dd-mm-yy hh:mm AM - Sender - text" (utils/notesSectionManager.js).
 * Connection acceptances never become message lines, so any line from the other side is a real
 * reply. The client is recognised by full name, first name, or "Me"/"You" (how some scrapes label
 * the owner). With no client name at all we cannot tell the two sides apart - answer false, never
 * a guess.
 *
 * Only ever ADDS the tick. Nothing here unticks a lead.
 */

// The same headers utils/notesSectionManager.js writes.
const SECTION_HEADERS = { linkedin: '=== LINKEDIN MESSAGES ===', salesnav: '=== SALES NAVIGATOR ===' };

const LINE = /^\d{2}-\d{2}-\d{2}[^\n]*?\s-\s([^\n]*?)\s-\s/;
const OWNER_WORDS = new Set(['me', 'you', 'myself']);

/** Senders of the message lines in one Notes section. */
function sendersOf(section) {
  const out = [];
  for (const raw of String(section || '').split(/\r?\n/)) {
    const m = raw.trim().match(LINE);
    if (m && m[1].trim()) out.push(m[1].trim());
  }
  return out;
}

/** Is this sender the client themselves? */
function isClient(sender, clientName) {
  const s = String(sender || '').trim().toLowerCase();
  if (OWNER_WORDS.has(s)) return true;
  const full = String(clientName || '').trim().toLowerCase();
  if (!full) return false;
  if (s === full) return true;
  const first = full.split(/\s+/)[0];
  // "Rick" or "Rick Wong (InFocus)" - the client's own first word leads the sender.
  return !!first && (s === first || s.startsWith(`${first} `));
}

/**
 * True when the Notes hold at least one LinkedIn message from someone other than the client.
 * @param {string} notes      the lead's Notes
 * @param {string} clientName the client's name as on their record ("Rick Wong")
 */
function leadHasReplied(notes, clientName) {
  if (!String(clientName || '').trim()) return false;
  const text = String(notes || '');
  for (const key of ['linkedin', 'salesnav']) {
    if (sendersOf(getSectionQuiet(text, key)).some((s) => !isClient(s, clientName))) return true;
  }
  return false;
}

// Read the section directly, as services/reconnectQueue.js does: getSection writes debug lines on
// every call, and the backfill reads thousands of records.
function getSectionQuiet(notes, key) {
  const header = SECTION_HEADERS[key];
  const start = notes.indexOf(header);
  if (start < 0) return '';
  const after = notes.slice(start + header.length);
  const end = after.search(/^=== .+ ===\s*$/m);
  return end < 0 ? after : after.slice(0, end);
}

module.exports = { leadHasReplied, isClient, sendersOf };
