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
 * whether a new message really went out (sendProven). When that save is for someone who is
 * connected and still untouched on the list, the server ticks them Messaged.
 *
 * Only a PROVEN send counts - a save also runs when a thread is merely opened.
 * A status already set (Messaged, or Skipped by the client's own choice) is never changed.
 *
 * HOW LONG AGO THEY CONNECTED DOES NOT MATTER (Guy, 10 Dec 2026). This had a 30-day limit, while
 * the list itself shows up to "All time". Guy McPhee's machine had been off a month, so every one
 * of his 155 was older than 30 days: he sent to Anirudh Venkat (connected 57 days before) and
 * Anirudh stayed on the list. The rule is now the list's own: on the list + a message went out =
 * off the list.
 *
 * Pure. Tested by tests/thanks-auto-tick.test.js.
 */

/**
 * Should this save tick the lead "Messaged"?
 * @param {object} a
 * @param {string} a.section        the capture's section ('linkedin' for a LinkedIn thread)
 * @param {boolean|null} a.sendProven  true only when the extension saw a new message go out
 * @param {string} a.dateConnected  the lead's Date Connected (blank = not connected)
 * @param {string} a.thanksStatus   the lead's current Thanks Status (blank = still on the list)
 * @returns {{ tick: boolean, reason: string }}
 */
function shouldAutoTickThanks({ section, sendProven, dateConnected, thanksStatus } = {}) {
  if (section !== 'linkedin') return { tick: false, reason: 'not a LinkedIn conversation' };
  if (sendProven !== true) return { tick: false, reason: 'no proven send' };
  if (String(thanksStatus || '').trim()) return { tick: false, reason: `already ${thanksStatus}` };
  const connected = Date.parse(String(dateConnected || ''));
  if (!Number.isFinite(connected)) return { tick: false, reason: 'not connected' };
  return { tick: true, reason: 'welcome message sent' };
}

module.exports = { shouldAutoTickThanks };
