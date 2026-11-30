/**
 * A welcome message sent from LinkedIn ticks the person off "New connections to welcome" by itself
 * (Dean Hobin, 30 Nov 2026).
 *
 * WHY: Wingguy only counted a new-connection message once the client ticked that person
 * "Messaged" in the portal by hand. Most clients send the message in LinkedIn and never go back to
 * tick, so the list stayed full and the count read low - Dean's weekly figures said "35 drafted
 * together, Wingguy doesn't count these until they're marked Messaged".
 *
 * The extension already saves the conversation when the client presses Send, and 0.3.40+ says
 * whether a new message really went out (sendProven). When that save is for someone who connected
 * recently and is still untouched on the list, the server ticks them Messaged.
 *
 * Only a PROVEN send counts - a save also runs when a thread is merely opened. Only a recent
 * connection counts, so a follow-up to someone connected two years ago is not counted as a welcome.
 * A status already set (Messaged, or Skipped by the client's own choice) is never changed.
 *
 * Pure. Tested by tests/thanks-auto-tick.test.js.
 */

const WINDOW_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Should this save tick the lead "Messaged"?
 * @param {object} a
 * @param {string} a.section        the capture's section ('linkedin' for a LinkedIn thread)
 * @param {boolean|null} a.sendProven  true only when the extension saw a new message go out
 * @param {string} a.dateConnected  the lead's Date Connected (blank = not connected)
 * @param {string} a.thanksStatus   the lead's current Thanks Status (blank = still on the list)
 * @param {Date}   [a.now]
 * @returns {{ tick: boolean, reason: string }}
 */
function shouldAutoTickThanks({ section, sendProven, dateConnected, thanksStatus, now = new Date() } = {}) {
  if (section !== 'linkedin') return { tick: false, reason: 'not a LinkedIn conversation' };
  if (sendProven !== true) return { tick: false, reason: 'no proven send' };
  if (String(thanksStatus || '').trim()) return { tick: false, reason: `already ${thanksStatus}` };
  const connected = Date.parse(String(dateConnected || ''));
  if (!Number.isFinite(connected)) return { tick: false, reason: 'not connected' };
  const days = (now.getTime() - connected) / DAY_MS;
  if (days > WINDOW_DAYS) return { tick: false, reason: `connected ${Math.floor(days)} days ago` };
  return { tick: true, reason: 'welcome message sent' };
}

module.exports = { shouldAutoTickThanks, WINDOW_DAYS };
