// services/wingguyNamedTimes.js
// "You named a time in an email and it is not in your calendar" (Guy, 9 Dec 2026 - the Jessica
// Carroll miss). On 8 Dec Guy and Jessica agreed their next call out loud, and his follow-up email
// said "Looking forward to Monday at 2pm". Nothing was ever booked. No flag could see it: the
// accepted-times flag (wingguyAcceptedTimes) needs the LEAD to pick a slot the coach offered in
// writing, and here the yes was spoken. The only written trace was the coach's own sentence.
//
// So this reads the coach's own sent mail: an email to one person that names exactly ONE coming day
// with a clock time is a promise, and the calendar either has that person on that day or it does not.
//
// Pure functions - no I/O. wingguyInboxMcp.namedNotBookedLines brings the sent mail and the calendar.
//
// Deliberately narrow, like its two neighbours:
//   - two or more days in one email is an OFFER, not a promise (the offered-times flag owns those);
//   - a sentence that asks ("would Thursday 2pm suit?") or looks back ("we spoke Monday at 2pm") is skipped;
//   - a bare "Monday" with no clock time is skipped - "catch you Monday" is not a meeting;
//   - the newest email to a person that names any day is the one that counts (a later one supersedes).

const { extractOfferedTimes } = require('./wingguyOfferedTimes');

const WD = '(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tues?|wed|thur?s?|fri|sat|sun)';
const WD_INDEX = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const CLOCK = '(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)\\b';
// "Monday at 2pm" / "Thursday, 10:30 am" / "Monday afternoon at 2pm"  (a date after the weekday is AU_RE's job)
const WD_THEN_TIME = new RegExp(`\\b(last\\s+)?${WD}\\b,?\\s+(?:(?:morning|afternoon|arvo|evening)\\s+)?(?:at\\s+|@\\s*)?${CLOCK}`, 'gi');
// "2pm on Monday" / "at 10am Thursday"   (not when a date follows: "2pm on Monday 14 December")
const TIME_THEN_WD = new RegExp(`\\b${CLOCK}\\s+(?:on\\s+)?(?:this\\s+|next\\s+)?${WD}\\b(?!,?\\s+\\d)`, 'gi');
const TOMORROW = new RegExp(`\\btomorrow\\b,?\\s+(?:(?:morning|afternoon|arvo|evening)\\s+)?(?:at\\s+|@\\s*)?${CLOCK}`, 'gi');

const ASKING = /\?|\b(would|could|how about|what about|does|do you|are you free|any chance|either|whichever|if that suits|let me know if)\b/i;
const LOOKING_BACK = /\b(spoke|met|chatted|caught up|talked|was|were|yesterday|earlier|missed)\b/i;

function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The sentence (or line) around position i - what gets quoted back, and what the guards read. */
function sentenceAt(text, i) {
  const before = text.slice(0, i);
  const start = Math.max(before.lastIndexOf('\n'), before.lastIndexOf('. '), before.lastIndexOf('! '), before.lastIndexOf('? ')) + 1;
  const rest = text.slice(i);
  const endRel = rest.search(/\n|[.!?](\s|$)/);
  const end = endRel === -1 ? text.length : i + endRel + 1;
  return text.slice(start, end).replace(/\s+/g, ' ').trim();
}

function clockLabel(hh, mm, ap) { return `${Number(hh)}${mm ? `:${mm}` : ''}${String(ap).toLowerCase()}`; }

/**
 * The coming days ONE sent email names with a clock time.
 * @param {string} text     the email body, quoted history already cut
 * @param {string} sentIso  YYYY-MM-DD it went out, in the coach's own zone
 * @returns {Array<{iso:string, time:string, quote:string}>}  one per distinct day, ascending
 */
function namedDays(text, sentIso) {
  const body = String(text || '');
  const sent = String(sentIso || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(sent)) return [];
  const sentWd = new Date(`${sent}T00:00:00Z`).getUTCDay();
  const found = new Map();
  const take = (iso, time, at) => {
    if (!iso || iso < sent) return;
    const quote = sentenceAt(body, at);
    if (ASKING.test(quote) || LOOKING_BACK.test(quote)) return;
    if (!found.has(iso)) found.set(iso, { iso, time, quote: quote.length > 140 ? `${quote.slice(0, 137)}...` : quote });
  };
  const nextWeekday = (word) => {
    const ahead = (WD_INDEX[word.slice(0, 3).toLowerCase()] - sentWd + 7) % 7;
    return addDays(sent, ahead);
  };
  let m;
  WD_THEN_TIME.lastIndex = 0;
  while ((m = WD_THEN_TIME.exec(body))) { if (!m[1]) take(nextWeekday(m[2]), clockLabel(m[3], m[4], m[5]), m.index); }
  TIME_THEN_WD.lastIndex = 0;
  while ((m = TIME_THEN_WD.exec(body))) take(nextWeekday(m[4]), clockLabel(m[1], m[2], m[3]), m.index);
  TOMORROW.lastIndex = 0;
  while ((m = TOMORROW.exec(body))) take(addDays(sent, 1), clockLabel(m[1], m[2], m[3]), m.index);
  // Dated forms ("Tuesday 12 January, 10:00 am") - only the ones that carry a clock time.
  for (const s of extractOfferedTimes(body, sent)) {
    const t = String(s.label || '').match(/(\d{1,2}(?::\d{2})?)\s*(am|pm)$/i);
    if (!t) continue;
    const at = body.search(new RegExp(`\\b${Number(s.iso.slice(8))}(?:st|nd|rd|th)?\\s+[a-z]{3,9}|[a-z]{3,9}\\.?\\s+${Number(s.iso.slice(8))}\\b`, 'i'));
    take(s.iso, `${t[1]}${t[2].toLowerCase()}`, at < 0 ? 0 : at);
  }
  return [...found.values()].sort((a, b) => (a.iso < b.iso ? -1 : 1));
}

/**
 * Who has a promised day outstanding. Per person, the NEWEST email that names any day decides:
 * one day = a promise, two or more = an offer (no promise).
 * @param {Array<{date:number, day:string, subject:string, to:Array<{name,email}>, text:string}>} sent
 * @param {{own:Set<string>, todayIso:string, maxRecipients?:number}} opts
 * @returns {Array<{email, name, iso, time, quote, subject, sentMs}>}
 */
function promisedDays(sent, { own, todayIso, maxRecipients = 3 } = {}) {
  const mine = own instanceof Set ? own : new Set(own || []);
  const decided = new Map();
  const newestFirst = (sent || []).filter((s) => s && s.date).slice().sort((a, b) => b.date - a.date);
  for (const s of newestFirst) {
    const people = (s.to || []).filter((p) => p && p.email && !mine.has(String(p.email).toLowerCase()));
    if (!people.length || people.length > maxRecipients) continue;
    if (people.every((p) => decided.has(p.email))) continue;
    const days = namedDays(s.text, s.day);
    if (!days.length) continue;
    for (const p of people) {
      if (decided.has(p.email)) continue;
      decided.set(p.email, days.length === 1
        ? { email: p.email, name: p.name || '', iso: days[0].iso, time: days[0].time, quote: days[0].quote, subject: s.subject || '', sentMs: s.date }
        : null);
    }
  }
  const today = String(todayIso || '').slice(0, 10);
  return [...decided.values()].filter((d) => d && d.iso >= today).sort((a, b) => (a.iso < b.iso ? -1 : a.iso > b.iso ? 1 : 0));
}

const lettersOnly = (s) => String(s || '').toLowerCase().replace(/[^a-z]/g, '');

/**
 * Is this calendar event WITH this person? Their address on the guest list; or their full name in
 * the title or on the guest list; or a guest whose address has the same name part (an invite that
 * went to sam.saad81@hotmail when the email went to sam.saad@work).
 */
function eventIsWith(ev, person) {
  const email = String(person.email || '').toLowerCase();
  const guests = (ev.attendees || []).filter((a) => a && a.email && !a.self);
  if (guests.some((a) => String(a.email).toLowerCase() === email)) return true;
  const local = lettersOnly(email.split('@')[0]);
  if (local.length >= 6 && guests.some((a) => lettersOnly(String(a.email).split('@')[0]) === local)) return true;
  const words = String(person.name || '').toLowerCase().split(/\s+/).filter((w) => w.length > 1);
  if (words.length >= 2) {
    const hay = `${ev.summary || ''} ${guests.map((a) => a.displayName || '').join(' ')}`.toLowerCase();
    if (words.every((w) => hay.includes(w))) return true;
  }
  return false;
}

/**
 * The promises the calendar does not back up.
 * @param {Array} promises   promisedDays() output
 * @param {Array<{day:string, ms:number, ev:Object}>} events  coming events, each with its coach-zone day
 * @returns {Array<promise & {nextMs:number|null}>}  nextMs = the next event with them on another day, if any
 */
function notInCalendar(promises, events) {
  const live = (events || []).filter((e) => e && e.ev && String(e.ev.status || '').toLowerCase() !== 'cancelled');
  const out = [];
  for (const p of promises || []) {
    const theirs = live.filter((e) => eventIsWith(e.ev, p));
    if (theirs.some((e) => e.day === p.iso)) continue;
    const next = theirs.filter((e) => e.day > p.iso).sort((a, b) => a.ms - b.ms)[0];
    out.push({ ...p, nextMs: next ? next.ms : null });
  }
  return out;
}

module.exports = { namedDays, promisedDays, eventIsWith, notInCalendar };
