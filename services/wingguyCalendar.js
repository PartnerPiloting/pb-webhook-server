// services/wingguyCalendar.js
// Wingguy Slice 2 — calendar availability for the chat AGENT (the "hands" behind the
// check_availability tool). Thin wrapper over the PROVEN building blocks the Smart Booking
// Assistant + the /api/calendar/availability route already use:
//   - calendarServiceAccount.getBatchAvailability (Google service-account free/busy)
//   - the coach's Calendar Email (any provider; column formerly 'Google Calendar Email') + Timezone from the Master Clients base
//   - leadLocationResolver for the lead's timezone (AU/NZ list + world DB; falls back to the coach's tz)
//
// Returns timezone-correct DISPLAY STRINGS for both sides so the agent never does timezone math
// itself — it just picks slots and writes the message using `display` (coach) / `leadDisplay` (lead).
// Hard rules (no double-book, timezone correctness) stay here in code; soft prefs live in
// config/wingguyBookingPrefs.js and are applied by the agent.

const { DateTime } = require('luxon');
const { resolveLeadTimezone } = require('./leadLocationResolver');
const { getBookingPrefsFor } = require('../config/wingguyBookingPrefs');
const { createCalendarEvent, updateCalendarEventTime, deleteCalendarEvent, getMeetingsInWindow, googleAllDayNormalise, alsoInviteEmails } = require('./calendarProvider');

const DEFAULT_TZ = 'Australia/Brisbane';
const DAYS_TO_SCAN = 49;     // ~7 weeks ahead — the visibility CEILING (free/busy fetch window). Widened from 21
                             // (2026-07-20) so the offer horizon reaches roughly a month further out; leads were
                             // hitting "just outside the booking horizon" for the week-after-next-after-next. The
                             // near-first nearness rule (this week + next, includeFarWeeks to go further) is separate
                             // and unchanged — this only sets how far we CAN see, not what we offer by default.
const DAY_START_HOUR = 9;    // business-hours window the free/busy scan considers
const DAY_END_HOUR = 17;

// Coach calendar identity from the Master Clients base. Returns BOTH the Google service-account
// share (calendarEmail) AND the per-tenant Nylas grant, so callers can pick the right read path:
//   - a client who shared their calendar with our service account (Guy) → Google read (proven, untouched)
//   - a Nylas-only client (onboarded via hosted auth — no service-account share) → Nylas read
// Does NOT throw on a missing Google email anymore — a Nylas-only client is valid. Throws only if
// NEITHER path is possible (no email and no grant).
async function getCoachCalendarInfo(clientId) {
  // No fields[] selection on purpose: Airtable 422s the WHOLE request if a named field doesn't
  // exist yet, which couples deploys to schema rollouts (the Calendar Read IDs / Calendar Write ID
  // fields ship via scripts/add-multi-calendar-fields.js). One record's full field set is tiny;
  // a missing field simply reads as undefined -> null -> default behaviour.
  const url =
    `https://api.airtable.com/v0/${process.env.MASTER_CLIENTS_BASE_ID}/Clients` +
    `?filterByFormula=LOWER({Client ID})=LOWER('${clientId}')`;
  const resp = await fetch(url, { headers: { Authorization: `Bearer ${process.env.AIRTABLE_API_KEY}` } });
  if (!resp.ok) throw new Error(`client calendar lookup failed (${resp.status})`);
  const data = await resp.json();
  const rec = data.records && data.records[0];
  if (!rec) throw new Error(`client "${clientId}" not found in Master Clients base`);
  const calendarEmail = rec.fields['Calendar Email'] || rec.fields['Google Calendar Email'] || null; // renamed column; legacy fallback
  const timezone = rec.fields['Timezone'] || DEFAULT_TZ;
  const nylasGrantId = rec.fields['Nylas Grant ID'] || null;
  const calendarProvider = rec.fields['Calendar Provider'] || null;
  // Unipile (the Nylas replacement): ONE account_id covers calendar + email. Without this a
  // Unipile-only tenant read as "no calendar" here and unipileEnv() fell back to the shared
  // UNIPILE_ACCOUNT_ID env var (unset on prod, so it failed closed — keep that env var unset).
  const unipileAccountId = rec.fields['Unipile Account ID'] || null;
  // Direct-provider (e.g. Zoho) credentials — the calendar equivalent of a Nylas grant.
  const calendarProviderToken = rec.fields['Calendar Provider Token'] || null;
  const calendarProviderDomain = rec.fields['Calendar Provider Domain'] || null;
  // Multi-calendar scope: READ many (blank = default calendar; "all"; or explicit ids) so the
  // no-double-book guarantee sees every calendar the coach keeps; WRITE to the ONE nominated
  // calendar (blank = the provider default) so "where did that meeting go?" has a boring answer.
  const calendarReadIds = rec.fields['Calendar Read IDs'] || null;
  const calendarWriteId = rec.fields['Calendar Write ID'] || null;
  // Fallback identity for "which attendee is the coach" on lanes where Calendar Email must stay
  // blank (Unipile) — see calendarProvider.coachSelfEmail. Never used as a calendar credential.
  const clientEmailAddress = rec.fields['Client Email Address'] || null;
  // The member's own other address(es), added to every booking (calendarProvider.alsoInviteEmails).
  const bookingAlsoInvite = rec.fields['Booking Also Invite'] || null;
  if (!calendarEmail && !nylasGrantId && !unipileAccountId && !calendarProviderToken) {
    throw new Error('No calendar for this client — share a calendar with the service account (Google), connect via Unipile/Nylas, or connect a direct provider (e.g. Zoho) first.');
  }
  return { calendarEmail, timezone, nylasGrantId, calendarProvider, unipileAccountId, calendarProviderToken, calendarProviderDomain, calendarReadIds, calendarWriteId, clientEmailAddress, bookingAlsoInvite };
}

// The calendar provider a coach actually uses. ADDITIVE + Guy-safe: if the client shared a Google
// calendar with our service account, keep reading via Google (Guy's grandfathered proven path) — even
// if their provider field says otherwise. Otherwise it's their own provider (nylas | zoho | …), or
// nylas when a grant exists but no explicit provider is set. So a new tenant (Nylas or a direct
// provider like Zoho) gets a working read+write without ever touching Guy's setup.
function providerForInfo(info) {
  if (info.calendarEmail) return 'google';
  if (info.calendarProvider) return String(info.calendarProvider).trim().toLowerCase();
  if (info.nylasGrantId) return 'nylas';
  if (info.unipileAccountId) return 'unipile'; // account id present but Calendar Provider unset
  return 'google';
}

// True when this coach reads/writes through the pluggable calendarProvider seam (nylas | zoho | …),
// i.e. anything other than the legacy Google service-account share.
function usesProviderSeam(info) {
  return providerForInfo(info) !== 'google';
}

// Coach-shaped object for calendarProvider.* — carries whichever provider's credentials apply
// (Nylas grant AND/OR a direct-provider token like Zoho); the seam reads what its branch needs.
function coachForCalendar(info) {
  return {
    calendarProvider: providerForInfo(info),
    nylasGrantId: info.nylasGrantId,
    unipileAccountId: info.unipileAccountId || null,
    googleCalendarEmail: info.calendarEmail || '',
    // Last-resort "who is me" for self-attendee detection — blank Calendar Email is the norm on the
    // Unipile lane, and without this no event ever looks like the coach's own (calendarProvider.js).
    clientEmailAddress: info.clientEmailAddress || null,
    // So reads drop the member's own other address from attendees (never mistaken for a guest).
    bookingAlsoInvite: info.bookingAlsoInvite || null,
    calendarProviderToken: info.calendarProviderToken || null,
    calendarProviderDomain: info.calendarProviderDomain || null,
    // The ONE nominated write target: the seam reads whichever name its branch uses (Zoho uid /
    // Nylas calendar id / Unipile calendarWriteId). Blank = the provider default, today's behaviour.
    calendarUid: info.calendarWriteId || null,
    nylasCalendarId: info.calendarWriteId || null,
    calendarWriteId: info.calendarWriteId || null,
    // Read scope for the multi-calendar busy-merge (blank | "all" | explicit ids).
    calendarReadIds: info.calendarReadIds || null,
    timezone: info.timezone,
  };
}

// The Google service-account read set: the primary share plus any extra calendar emails listed in
// Calendar Read IDs ("all" is meaningless for a service account — it only sees explicit shares).
function googleReadSet(info) {
  const raw = String(info.calendarReadIds || '').trim();
  if (!raw || /^all$/i.test(raw)) return info.calendarEmail;
  const extras = raw.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  return extras.length ? [...new Set([info.calendarEmail, ...extras])] : info.calendarEmail;
}

function formatInTz(isoTime, timezone) {
  return new Date(isoTime).toLocaleString('en-AU', {
    weekday: 'short', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true, timeZone: timezone,
  });
}

// today's date (YYYY-MM-DD) in a given timezone, so "today"/"tomorrow" are correct for the coach
function todayInTz(tz) {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  return fmt.format(new Date());
}

// Time-only display in a timezone, matching the Google path's slot.display style ("9:30 am").
function timeOnlyInTz(isoTime, timezone) {
  return new Date(isoTime).toLocaleTimeString('en-AU', {
    hour: 'numeric', minute: '2-digit', hour12: true, timeZone: timezone,
  }).toLowerCase();
}

// Pure, testable: turn a coach's BUSY meetings into free 30-min slots across N days, in the SAME shape
// getBatchAvailability returns (so the Nylas read drops into getAvailabilityForCoach unchanged). Day
// boundaries + the business-hours window are computed in the COACH's timezone via luxon (DST-correct).
//   busyEvents: [{ start, end }] ISO instants (the coach's real meetings)
//   dates:      [YYYY-MM-DD] in the coach's timezone
// Returns [{ date, day, meetingCount, freeSlots: [{ time, display, leadDisplay }] }].
function buildDaysFromBusy({ busyEvents, dates, yourTimezone, leadTimezone, startHour = DAY_START_HOUR, endHour = DAY_END_HOUR, slotMins = 30, lunch = null }) {
  const busy = (busyEvents || [])
    // All-day markers ("Leave", birthdays) must never blanket-block a day's slots — the provider
    // seam already drops them by default; this guards direct callers too.
    .filter((e) => !e.allDay)
    .map((e) => ({ s: new Date(e.start).getTime(), e: new Date(e.end).getTime() }))
    .filter((b) => Number.isFinite(b.s) && Number.isFinite(b.e) && b.e > b.s);
  const overlaps = (s, e) => busy.some((b) => b.s < e && b.e > s);
  const slotMs = slotMins * 60000;

  return dates.map((date) => {
    const dayStart = DateTime.fromISO(`${date}T00:00`, { zone: yourTimezone }).set({ hour: startHour, minute: 0, second: 0, millisecond: 0 });
    const dayEnd = dayStart.set({ hour: endHour, minute: 0 });
    const dayStartMs = dayStart.toMillis();
    const dayEndMs = dayEnd.toMillis();
    const freeSlots = [];
    for (let t = dayStartMs; t + slotMs <= dayEndMs; t += slotMs) {
      if (overlaps(t, t + slotMs)) continue;
      const iso = new Date(t).toISOString();
      freeSlots.push({ time: iso, display: timeOnlyInTz(iso, yourTimezone), leadDisplay: formatInTz(iso, leadTimezone) });
    }
    // meetingCount = REAL meetings (window-scoped already; also exclude the coach's own lunch block
    // so the daily cap means client calls — same rule as countRealMeetings on the Google path).
    const lunchStartMin = lunch ? hhmmToMin(lunch.start) : null;
    const lunchEndMin = lunchStartMin != null ? lunchStartMin + (lunch.durationMins || 0) : null;
    return {
      date,
      day: dayStart.toFormat('ccc'),
      meetingCount: busy.filter((b) => {
        if (!(b.s < dayEndMs && b.e > dayStartMs)) return false;
        if (lunchStartMin == null) return true;
        const sMin = minutesInTz(new Date(b.s).toISOString(), yourTimezone);
        return sMin == null || sMin < lunchStartMin || sMin >= lunchEndMin;
      }).length,
      freeSlots,
    };
  });
}

// The hours the free/busy scan has to SEE. Guy's 9-17 stays the floor of the window, widened to take
// in a person's own earliest start and latest start + meeting + gap (David Gould, 10 Nov 2026: his
// only Monday slot is 5:30pm, which a 9-17 scan can never produce). Whole hours - the scan grid
// starts on the hour and walks in 30-minute steps, so 8:30 and 5:30 starts both land on it.
function scanHoursFor(prefs) {
  const p = prefs || {};
  const len = p.meetingLengthMins || 30;
  const e = hhmmToMin(p.earliestStart);
  const l = hhmmToMin(p.lastStart);
  const startHour = e == null ? DAY_START_HOUR : Math.min(DAY_START_HOUR, Math.floor(e / 60));
  const endHour = l == null ? DAY_END_HOUR : Math.min(24, Math.max(DAY_END_HOUR, Math.ceil((l + len) / 60)));
  return { startHour, endHour };
}

// The real (busy, timed) events touching one coach-tz date, as { start, end } ISO - what the
// gap-between-meetings check looks at. Kept per day on the availability result.
function busyForDate(events, date, tz) {
  const dayStart = DateTime.fromISO(`${date}T00:00`, { zone: tz }).toMillis();
  const dayEnd = dayStart + 24 * 3600000;
  return (events || [])
    .filter((e) => !e.allDay && !e.isFree && e.start && e.end && String(e.start).includes('T'))
    .map((e) => ({ start: new Date(e.start).toISOString(), end: new Date(e.end).toISOString() }))
    .filter((b) => Date.parse(b.start) < dayEnd + 6 * 3600000 && Date.parse(b.end) > dayStart - 6 * 3600000);
}

// Returns { yourTimezone, leadTimezone, days: [{ date, day, freeSlots: [{ time, display, leadDisplay }] }] }
// `time` is the slot's start as an ISO string — the agent passes it straight to book_meeting (no math).
async function getAvailabilityForCoach(clientId, leadLocation = '') {
  const info = await getCoachCalendarInfo(clientId);
  const yourTimezone = info.timezone;
  // leadTzDetected distinguishes a REAL detection from the silent assume-coach's-tz fallback, so
  // every surface can tell the coach where the lead is based — or that it doesn't know (Guy's
  // "can Wingguy always say where the recipient is based?", 2026-07-13). Resolution is the AU/NZ
  // list first, then the world database; an ambiguous name ("Springfield") comes back NOT detected
  // with leadTzCandidates so the agent can ask which one (Guy 2026-08-28).
  const resolved = resolveLeadTimezone(leadLocation);
  const detectedTz = resolved.detected ? resolved.timezone : null;
  const leadTimezone = detectedTz || yourTimezone;
  const leadTzDetected = !!detectedTz;
  const leadTzCandidates = resolved.candidates;
  const leadTzAssumedNote = resolved.assumedNote;

  const dateStr = todayInTz(yourTimezone);
  const dates = [];
  for (let i = 0; i < DAYS_TO_SCAN; i++) {
    dates.push(DateTime.fromISO(`${dateStr}T12:00`, { zone: yourTimezone }).plus({ days: i }).toFormat('yyyy-MM-dd'));
  }
  const prefs = await getBookingPrefsFor(clientId);
  const { startHour, endHour } = scanHoursFor(prefs);

  // Provider-seam client (no service-account share) → read busy events via their provider (Nylas or
  // a direct provider like Zoho) and build slots.
  if (usesProviderSeam(info)) {
    const windowStart = DateTime.fromISO(`${dates[0]}T00:00`, { zone: yourTimezone }).toJSDate();
    const windowEnd = DateTime.fromISO(`${dates[dates.length - 1]}T23:59`, { zone: yourTimezone }).toJSDate();
    const { events, error } = await getMeetingsInWindow(coachForCalendar(info), windowStart, windowEnd);
    if (error) throw new Error(`${providerForInfo(info)} availability read failed: ${error}`);
    const days = buildDaysFromBusy({ busyEvents: events, dates, yourTimezone, leadTimezone, startHour, endHour, lunch: prefs.lunch })
      .map((d) => ({ ...d, busy: busyForDate(events, d.date, yourTimezone) }));
    return { yourTimezone, leadTimezone, leadLocation, leadTzDetected, leadTzCandidates, leadTzAssumedNote, days };
  }

  // Google service-account read (Guy's proven path — unchanged unless Calendar Read IDs lists
  // extra shared calendars, which merge into the busy set via one multi-item freebusy call).
  const calendarService = require('../config/calendarServiceAccount.js');
  const { days, error } = await calendarService.getBatchAvailability(
    googleReadSet(info), dates, startHour, endHour, yourTimezone
  );
  if (error) throw new Error(error);

  const mapped = (days || []).map((d) => ({
    date: d.date,
    day: d.day,
    // How many REAL meetings Guy already has that day — drives the "least busy" bias AND the hard
    // daily cap, so it must mean client calls, not calendar blocks (see countRealMeetings).
    meetingCount: countRealMeetings(d.events, yourTimezone, prefs, { startHour, endHour }),
    busy: busyForDate(d.events, d.date, yourTimezone),
    freeSlots: (d.freeSlots || []).map((s) => ({
      time: s.time,
      display: s.display || s.displayRange,
      leadDisplay: formatInTz(s.time, leadTimezone),
    })),
  }));

  return { yourTimezone, leadTimezone, leadLocation, leadTzDetected, leadTzCandidates, leadTzAssumedNote, days: mapped };
}

// A "meeting" for the daily count = a BUSY event overlapping the booking-hours window (9–17, or the
// person's own wider window) that isn't the coach's own lunch block (an event STARTING inside his
// lunch hold). Counting everything made maxMeetingsPerDay:4 mean "2 client calls" — the personal
// Lunch (in-window) and Dinner (out-of-window, but returned for the day) blocks ate the cap, and the
// live one-booking-door check (2026-07-06) showed only 3 offerable days in a 3-week window.
function countRealMeetings(events, tz, prefs, { startHour = DAY_START_HOUR, endHour = DAY_END_HOUR } = {}) {
  const winStart = startHour * 60;
  const winEnd = endHour * 60;
  const lunchStart = hhmmToMin(prefs && prefs.lunch && prefs.lunch.start);
  const lunchEnd = lunchStart != null ? lunchStart + ((prefs.lunch && prefs.lunch.durationMins) || 0) : null;
  return (events || []).filter((e) => {
    if (e.isFree || !e.start || !e.end) return false;
    const sMin = minutesInTz(e.start, tz);
    const endMin = minutesInTz(e.end, tz);
    if (sMin == null || endMin == null) return false;
    if (!(sMin < winEnd && endMin > winStart)) return false;                      // outside booking hours (e.g. Dinner)
    if (lunchStart != null && sMin >= lunchStart && sMin < lunchEnd) return false; // his own lunch block
    return true;
  }).length;
}

// ── "Warn, don't block" booking (2026-06-30) ────────────────────────────────────────────────────
// Guy can propose ANY time (on/off the availability grid). Timezone correctness stays a HARD rule in
// code (luxon does the wall-clock→instant conversion so the model never does tz math); clash with an
// existing meeting is SURFACED, never silently blocked — a conscious double-book is allowed upstream.

// Build a DST-correct UTC ISO from a wall-clock date+time interpreted in a given IANA timezone.
// Accepts 24h ("14:00") or 12h ("2:00pm" / "2 pm") time. Returns null if it can't be parsed.
function wallClockToISO(date, time, timezone) {
  const t = String(time || '').trim().replace(/\s+/g, '').toLowerCase();
  const stamp = `${String(date || '').trim()} ${t}`;
  for (const fmt of ['yyyy-MM-dd H:mm', 'yyyy-MM-dd h:mma', 'yyyy-MM-dd ha', 'yyyy-MM-dd h:mm']) {
    const dt = DateTime.fromFormat(stamp, fmt, { zone: timezone });
    if (dt.isValid) return dt.toUTC().toISO();
  }
  return null;
}

// The coach's real events across a set of coach-timezone dates, in ONE read per source. Split out of
// clashesForWindow so the single-time check (check_time, book_meeting) and the multi-slot backstop
// (propose_times) read the calendar exactly the same way — the lesson from inLunch: when only one
// caller applies a rule, the other one is the hole. `dates` = ['yyyy-MM-dd'] in the coach's tz.
async function busyEventsForDates(info, dates) {
  const yourTimezone = info.timezone;
  const days = [...new Set(dates)].sort();
  if (!days.length) return [];
  const spanStart = DateTime.fromISO(`${days[0]}T00:00`, { zone: yourTimezone }).toJSDate();
  const spanEnd = DateTime.fromISO(`${days[days.length - 1]}T23:59`, { zone: yourTimezone }).toJSDate();

  if (usesProviderSeam(info)) {
    const r = await getMeetingsInWindow(coachForCalendar(info), spanStart, spanEnd);
    if (r.error) throw new Error(`${providerForInfo(info)} clash read failed: ${r.error}`);
    // Provider events returned are real (busy) meetings — no transparency flag, treat all as busy.
    return (r.events || []).map((e) => ({ ...e, isFree: false }));
  }

  // Primary calendar via getBatchAvailability (transparency-aware — a "Free"-marked event is not a
  // clash, and an all-day event that is NOT marked free blocks the day, which is what caught Guy's
  // "Moving in to our New Home" on 18 Sep 2026).
  const calendarService = require('../config/calendarServiceAccount.js');
  const { days: read, error } = await calendarService.getBatchAvailability(
    info.calendarEmail, days, DAY_START_HOUR, DAY_END_HOUR, yourTimezone
  );
  if (error) throw new Error(error);
  // getBatchAvailability hands an all-day event through as a bare date ("2026-09-18"), which
  // new Date() reads as UTC midnight — 10am in Brisbane. Left alone, Guy's all-day "Moving in to our
  // New Home" would block 10am Fri to 10am Sat: it catches a 2pm Friday by luck, misses a 9am
  // Friday, and falsely blocks Saturday morning. googleAllDayNormalise pins the span to the coach's
  // own midnights, which is what the whole-day block is supposed to mean.
  let events = (read || [])
    .flatMap((d) => (d && d.events) || [])
    .map((e) => googleAllDayNormalise(e, yourTimezone));
  // Extra read calendars (Calendar Read IDs) clash too — that's the whole point of multi-read.
  // Read via the seam (all-day events already dropped there; anything timed counts as busy).
  const readSet = googleReadSet(info);
  if (Array.isArray(readSet) && readSet.length > 1) {
    const extras = readSet.filter((id) => id !== info.calendarEmail);
    const r = await getMeetingsInWindow(
      { calendarProvider: 'google', googleCalendarEmail: extras[0], calendarReadIds: extras.join(', '), timezone: yourTimezone },
      spanStart, spanEnd
    );
    if (r.error) throw new Error(`extra-calendar clash read failed: ${r.error}`);
    events = events.concat((r.events || []).map((e) => ({ ...e, isFree: false })));
  }
  return events;
}

// Pure: which of `events` overlap [start, start+len). Returns [{ summary, display }] — empty means
// the window is free. `display` is in the coach's timezone.
function overlappingEvents(events, startISO, len, yourTimezone) {
  const start = new Date(startISO).getTime();
  const end = start + len * 60000;
  return (events || [])
    .filter((e) => !e.isFree && e.start && e.end)
    .filter((e) => {
      const es = new Date(e.start).getTime();
      const ee = new Date(e.end).getTime();
      return Number.isFinite(es) && Number.isFinite(ee) && es < end && ee > start;
    })
    .map((e) => ({ summary: e.summary || '(busy)', display: formatInTz(e.start, yourTimezone) }));
}

// Busy meetings on the candidate's day that overlap [start, end). Returns [{ summary, display }] —
// empty means the window is free. `display` is in the coach's timezone. Provider-aware: a Nylas-only
// client reads via their grant, Guy via the Google service account (proven path).
async function clashesForWindow(info, startISO, len) {
  const yourTimezone = info.timezone;
  const dateInCoachTz = DateTime.fromJSDate(new Date(startISO)).setZone(yourTimezone).toFormat('yyyy-MM-dd');
  const events = await busyEventsForDates(info, [dateInCoachTz]);
  return overlappingEvents(events, startISO, len, yourTimezone);
}

/**
 * THE OFFER BACKSTOP (Guy, 2026-09-17 — the Tammie Lee message). propose_times filtered its slots on
 * hours, lunch, weekends, notice and the past, but NEVER looked at the calendar. So an ISO the model
 * invented rather than took from check_availability — Friday 2:00 pm, a weekday, inside hours, not
 * lunch, enough notice — passed every filter and was formatted into the draft as an authoritative
 * time list, on a day Guy had blocked out all day to move house. The lead had said "Friday PM suits
 * me", the model agreed first and looked for times afterwards, and nothing downstream could catch it:
 * the clash guard only fires at book_meeting, by which point the message has already been sent.
 *
 * Same lesson as the house dash and the stage-1 opener: a must-never-happen is a code check, not a
 * request. One read for every candidate date, so a 4-slot list costs one calendar call.
 *
 * @returns {Promise<Map<string, Array<{summary,display}>>>} only the ISOs that clash appear as keys.
 */
async function clashingSlots(clientId, isos, durationMins) {
  const list = (Array.isArray(isos) ? isos : []).filter((i) => !isNaN(Date.parse(i)));
  const out = new Map();
  if (!list.length) return out;
  const info = await getCoachCalendarInfo(clientId);
  const prefs = await getBookingPrefsFor(clientId);
  const len = Number(durationMins) > 0 ? Number(durationMins) : (prefs.meetingLengthMins || 30);
  const tz = info.timezone;
  const events = await busyEventsForDates(info, list.map((i) => dateStrInTz(i, tz)));
  for (const iso of list) {
    let clashes = overlappingEvents(events, iso, len, tz);
    // The person's own gap between meetings (bufferMins) - a time that sits too close to another
    // meeting is not on offer either, so the backstop names it the same way.
    const buf = Number(prefs.bufferMins) || 0;
    if (!clashes.length && buf) {
      clashes = overlappingEvents(events, new Date(Date.parse(iso) - buf * 60000).toISOString(), len + 2 * buf, tz)
        .map((c) => ({ ...c, summary: `${c.summary} - inside the ${buf}-minute gap kept between meetings` }));
    }
    if (clashes.length) out.set(iso, clashes);
  }
  return out;
}

// Verify a SPECIFIC proposed time (Guy's words → date/time/side). Code owns the timezone conversion
// and the clash read; returns both-side display strings + any clashes so the agent can WARN before
// booking. Returns { ok, startISO, durationMins, display, leadDisplay, yourTimezone, leadTimezone,
// leadTzDetected, clashes }.
async function checkProposedTime(clientId, { date, time, side = 'coach', leadLocation = '', durationMins }) {
  const info = await getCoachCalendarInfo(clientId);
  const yourTimezone = info.timezone;
  // Same real-detection-vs-silent-fallback split as getAvailabilityForCoach: with no recognised
  // location the fallback made leadDisplay echo the coach's clock, and every surface then asserted
  // "the clocks are identical" for a lead who was actually 2 hours away (Pedro/Hong Kong,
  // 2026-08-28). leadTzDetected lets callers say "unknown" instead; an ambiguous name carries
  // candidates so the agent can ask "which Perth?".
  const resolved = resolveLeadTimezone(leadLocation);
  const detectedTz = resolved.detected ? resolved.timezone : null;
  const leadTzDetected = !!detectedTz;
  const leadTimezone = detectedTz || yourTimezone;
  if (side === 'lead' && !leadTzDetected) {
    const whichOne = resolved.ambiguous
      ? `"${leadLocation}" is AMBIGUOUS — could be ${resolved.candidates.map((c) => `${c.place} (${c.timezone})`).join(' or ')}. Ask the coach which one`
      : `${leadLocation ? `"${leadLocation}" NOT recognised` : 'NOT provided'} — a time given in the LEAD's timezone can't be converted without knowing where they are. Ask the coach where the lead is based`;
    return {
      ok: false,
      error: `Lead location ${whichOne}, save it to the lead's record, then re-run this check.`,
    };
  }
  const tz = side === 'lead' ? leadTimezone : yourTimezone;
  const startISO = wallClockToISO(date, time, tz);
  if (!startISO) return { ok: false, error: `Couldn't read "${date} ${time}" as a time — give a date (YYYY-MM-DD) and a clock time (e.g. 14:00 or 2:00pm).` };
  const prefs = await getBookingPrefsFor(clientId);
  const len = Number(durationMins) > 0 ? Number(durationMins) : (prefs.meetingLengthMins || 30);
  const clashes = await clashesForWindow(info, startISO, len);
  return {
    ok: true,
    startISO,
    durationMins: len,
    yourTimezone,
    leadTimezone,
    leadTzDetected,
    leadTzCandidates: resolved.candidates,
    leadTzAssumedNote: resolved.assumedNote,
    display: formatInTz(startISO, yourTimezone),
    leadDisplay: formatInTz(startISO, leadTimezone),
    clashes,
  };
}

// Clash check for an already-resolved ISO instant (used by book_meeting's no-accidental-double-book
// guard). Returns [{ summary, display }].
async function getClashesForISO(clientId, startISO, durationMins) {
  const info = await getCoachCalendarInfo(clientId);
  const prefs = await getBookingPrefsFor(clientId);
  const len = Number(durationMins) > 0 ? Number(durationMins) : (prefs.meetingLengthMins || 30);
  if (isNaN(new Date(startISO).getTime())) return [];
  return clashesForWindow(info, startISO, len);
}

// Label a meeting link by what it actually is, so a Teams/Meet invite never reads "Zoom".
// Unrecognised links get the neutral "Meeting link".
function meetingPlatformLabel(link) {
  const s = String(link || '').toLowerCase();
  if (/zoom\.(us|com)/.test(s)) return 'Zoom';
  if (/teams\.(microsoft|live)\.com|teams\.cloud\.microsoft/.test(s)) return 'Teams';
  if (/meet\.google\.com/.test(s)) return 'Meet';
  if (/webex\.com/.test(s)) return 'Webex';
  return 'Meeting link';
}

// Build the invite the way the coach lays it out and create it via the proven seam (Nylas write).
// Shared by POST /book (the legacy form path) and the chat agent's book_meeting tool so there's ONE
// booking implementation. Returns { ok, eventId, title, start, durationMins } or { ok:false, error }.
// Who goes on a booked invite: the lead, plus the member's own "also invite" address(es) so a
// meeting written to a second mailbox's calendar lands in their main diary too (10 Dec 2026).
// The lead is always first; an also-invite address that IS the lead is not repeated.
function bookingAttendees(coach, leadEmail, leadName) {
  const lead = String(leadEmail || '').trim().toLowerCase();
  const list = [{ email: leadEmail, name: leadName || '' }];
  for (const email of alsoInviteEmails(coach)) {
    if (email !== lead) list.push({ email, name: (coach && coach.clientName) || '' });
  }
  return list;
}

async function createBookingEvent(coach, { startISO, durationMins, leadEmail, leadName, leadLinkedIn, title, note, meetingLink }) {
  if (!startISO) return { ok: false, error: 'startISO required' };
  if (!leadEmail) return { ok: false, error: 'leadEmail required (the invite needs a guest address)' };
  // Last guard before an invite goes out: the address must be able to receive mail (Ayaan's invite
  // went to "gmail.com.looking" and bounced, 2026-10-12).
  const { undeliverableAddresses, describeUndeliverable } = require('../utils/emailDeliverable');
  const badGuest = await undeliverableAddresses([leadEmail]);
  if (badGuest.length) return { ok: false, error: describeUndeliverable(badGuest) };
  const start = new Date(startISO);
  if (isNaN(start.getTime())) return { ok: false, error: 'invalid startISO' };

  const prefs = await getBookingPrefsFor(coach.clientId);
  const len = Number(durationMins) > 0 ? Number(durationMins) : (prefs.meetingLengthMins || 30);
  const end = new Date(start.getTime() + len * 60000);
  const coachName = coach.clientName || 'Guy Wilson';
  const finalTitle = (title && String(title).trim()) || `${leadName || 'Lead'} & ${coachName}`;
  // Per-client invite identity wins; the shared default (Guy's) is the fallback so Guy is unchanged
  // and a new tenant only needs these fields filled to make invites carry THEIR Zoom/contacts.
  // A per-BOOKING meetingLink (the lead asked for Teams/Meet/etc; the human pasted a link in chat)
  // beats both — this one invite only, the standing link untouched.
  const zoom = (meetingLink && String(meetingLink).trim()) || coach.bookingZoom || prefs.yourZoom || '';
  const coachLinkedIn = coach.coachLinkedInUrl || prefs.coachLinkedIn;
  const coachPhoneNo = coach.coachPhone || prefs.coachPhone;

  // Invite body in the coach's layout (meeting link / lead's LinkedIn / coach contacts).
  const descLines = [];
  if (note) descLines.push(String(note));
  if (zoom) descLines.push(`${meetingPlatformLabel(zoom)}: ${zoom}`);
  if (leadLinkedIn) descLines.push(`${leadName || 'Guest'}: ${leadLinkedIn}`);
  const coachContacts = [coachLinkedIn, coachPhoneNo].filter(Boolean).join(' | ');
  if (coachContacts) descLines.push(`${coachName}: ${coachContacts}`);

  const reminders = Array.isArray(prefs.reminders) && prefs.reminders.length
    ? { use_default: false, overrides: prefs.reminders.map((r) => ({ reminder_minutes: r.minutes, reminder_method: r.method })) }
    : undefined;

  const result = await createCalendarEvent(coach, {
    title: finalTitle,
    description: descLines.join('\n'),
    startISO: start.toISOString(),
    endISO: end.toISOString(),
    attendees: bookingAttendees(coach, leadEmail, leadName),
    location: zoom || undefined,
    reminders,
  });
  if (!result.ok) return { ok: false, error: result.error };
  // Remembered so the bounce watch can tell a bounce from Google redirecting this invite to the
  // guest's old account address apart from a bad address (Ciaran Finnegan, 1 Dec 2026).
  require('./inviteLog').recordInvite(coach.clientId, { eventId: result.eventId, guestEmail: leadEmail, guestName: leadName, kind: 'booked' });
  return { ok: true, eventId: result.eventId, title: finalTitle, start: start.toISOString(), durationMins: len };
}

// ── Shared offer-time pipeline + booking guard (2026-07-06, the "one booking door") ─────────────
// ONE implementation of Guy's rules-in-code, used by BOTH the extension panel agent
// (services/wingguyChat.js) and the claude.ai connector tools (services/wingguyBookingMcp.js) —
// so every surface that offers or books times goes through the same guarantees: booking-hours
// bounds, lunch hold, no past/too-soon slots, the daily meeting cap, and the clash/hold guard.

// Minutes-since-midnight from "9:30" / "09:30" (prefs) or a display string like "9:00 am".
function hhmmToMin(s) { const m = String(s || '').match(/(\d{1,2}):(\d{2})/); return m ? (+m[1]) * 60 + (+m[2]) : null; }
function minFromDisplay(s) {
  const m = String(s || '').match(/(\d{1,2}):(\d{2})\s*(am|pm)/i);
  if (!m) return null;
  let h = (+m[1]) % 12; if (/pm/i.test(m[3])) h += 12;
  return h * 60 + (+m[2]);
}
// HARD bounds: never surface slots before earliestStart or after lastStart (the agent doesn't reliably
// hold the soft floor on its own — enforce it on the data so a sub-9:30 / post-16:30 slot can't be offered).
function withinBounds(slot, eMin, lMin) {
  const m = minFromDisplay(slot.display);
  return m == null ? true : (m >= eMin && m <= lMin);
}
// Minutes-since-midnight of an ISO instant IN a given timezone (for coach-hours/lunch checks).
function minutesInTz(iso, tz) {
  const s = new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: tz });
  return hhmmToMin(s);
}
// ── A person's own hours, checked on one slot (David Gould, 10 Nov 2026) ────────────────────────
// ONE check for every surface - check_availability (never offer it), propose_times (backstop),
// check_time and reschedule (warn) - the lesson from inLunch: when only one caller applies a rule,
// the other one is the hole. Returns a plain reason, or null when the start time is fine.
const WEEKDAY_KEY = { 1: 'mon', 2: 'tue', 3: 'wed', 4: 'thu', 5: 'fri', 6: 'sat', 7: 'sun' };
const WEEKDAY_LONG = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };
function clock12(hhmm) {
  const m = hhmmToMin(hhmm);
  const h = Math.floor(m / 60);
  const mm = String(m % 60).padStart(2, '0');
  return `${(h % 12) || 12}${mm === '00' ? '' : `:${mm}`}${h < 12 ? 'am' : 'pm'}`;
}
function bookingHoursProblem(iso, tz, prefs) {
  const cMin = minutesInTz(iso, tz);
  if (cMin == null || !prefs) return null;
  if (prefs.weekHours) {
    const key = WEEKDAY_KEY[DateTime.fromMillis(Date.parse(iso)).setZone(tz).weekday];
    const day = prefs.weekHours[key];
    if (!day) return `${WEEKDAY_LONG[key]} is not one of the coach's meeting days`;
    const f = hhmmToMin(day.first);
    const l = hhmmToMin(day.last);
    if (cMin < f || cMin > l) {
      const hours = day.first === day.last ? `${clock12(day.first)} start only` : `starts ${clock12(day.first)}-${clock12(day.last)}`;
      return `outside the coach's ${WEEKDAY_LONG[key]} hours (${hours})`;
    }
    return null;
  }
  const e = hhmmToMin(prefs.earliestStart);
  const l = hhmmToMin(prefs.lastStart);
  if (e != null && l != null && (cMin < e || cMin > l)) return 'outside the coach\'s booking hours';
  return null;
}
// The gap a person wants between meetings: the busy block that sits closer than bufferMins to a
// [start, start+len) meeting, or null. An overlap is a clash, not a gap - the clash guard names those.
function gapProblem(iso, len, busy, bufferMins) {
  const buf = Number(bufferMins) || 0;
  if (!buf || !Array.isArray(busy) || !busy.length) return null;
  const s = Date.parse(iso);
  const e = s + (len || 30) * 60000;
  return busy.find((b) => {
    const bs = Date.parse(b.start);
    const be = Date.parse(b.end);
    if (!(Number.isFinite(bs) && Number.isFinite(be))) return false;
    if (bs < e && be > s) return false;                   // overlapping = a clash, handled elsewhere
    return bs < e + buf * 60000 && be > s - buf * 60000;  // inside the gap either side
  }) || null;
}
// True if a slot START overlaps the coach's SOFT lunch hold, checked in the COACH's timezone.
// Centralised so check_availability (don't even offer the slot) and propose_times (backstop) agree —
// the bug was that only the backstop applied it, so a coach-noon slot could be surfaced and offered.
function inLunch(iso, tz, prefs, len) {
  if (!(prefs && prefs.lunch && prefs.lunch.soft)) return false;
  const lunchStart = hhmmToMin(prefs.lunch.start);
  if (lunchStart == null) return false;
  const lunchEnd = lunchStart + ((prefs.lunch && prefs.lunch.durationMins) || 0);
  const cMin = minutesInTz(iso, tz);
  if (cMin == null) return false;
  return cMin < lunchEnd && (cMin + (len || 0)) > lunchStart;
}
// Earliest date (yyyy-MM-dd, coach tz) a slot may fall on. Guy's "one CLEAR day's notice" rule was a
// soft instruction the model could (and did, 2026-07-06: Sarah was offered a time that had ALREADY
// PASSED that morning) ignore — now code enforces it. includeSoon (Guy explicitly asks for
// today/tomorrow) lifts the notice rule; nothing ever lifts the not-in-the-past rule.
function earliestOfferDate(tz, prefs, includeSoon) {
  const offsetDays = includeSoon ? 0 : ((Number.isFinite(prefs.minLeadDays) ? prefs.minLeadDays : 1) + 1);
  return DateTime.now().setZone(tz).plus({ days: offsetDays }).toFormat('yyyy-MM-dd');
}
function dateStrInTz(iso, tz) {
  return DateTime.fromMillis(Date.parse(iso)).setZone(tz).toFormat('yyyy-MM-dd');
}
function isWeekendInTz(iso, tz) {
  const wd = DateTime.fromMillis(Date.parse(iso)).setZone(tz).weekday;
  return wd === 6 || wd === 7;
}
// First date (yyyy-MM-dd) BEYOND the "near window" = this calendar week + next calendar week
// (weeks start Monday, coach tz). Guy's nearness rule (2026-07-06): book this week or next; later
// weeks only when the near window can't fill the options, or he explicitly asks (e.g. "book her for
// when I'm back from holidays").
function firstFarWeekDate(tz) {
  return DateTime.now().setZone(tz).startOf('week').plus({ weeks: 2 }).toFormat('yyyy-MM-dd');
}
// TODAY + week boundaries in the coach's timezone — the model's date anchor. Relative phrases
// ("next week") were being resolved by a model that was never told what today IS (the Vikas
// 2026-07-10 mis-offer: fallback-week days presented to the lead as "next week"), so code states
// it on every surface: the chat context, the check_availability result, and the MCP text.
function offerWindowInfo(tz) {
  const now = DateTime.now().setZone(tz);
  const thisMon = now.startOf('week');
  const span = (mon) => `Mon ${mon.toFormat('d LLL')} to Sun ${mon.plus({ days: 6 }).toFormat('d LLL')}`;
  return {
    today: now.toFormat('cccc d LLLL yyyy'),
    timezone: tz,
    thisWeek: span(thisMon),
    nextWeek: span(thisMon.plus({ weeks: 1 })),
    farWeeksStart: firstFarWeekDate(tz),
  };
}
// Human place name for a timezone marker line, e.g. "Australia/Perth" → "Perth".
function tzCity(tz) {
  return (String(tz || '').split('/').pop() || '').replace(/_/g, ' ');
}
// REAL-CLOCK gap for one instant: minutes the LEAD's clock is ahead of the coach's (0 = same
// clock). Two IANA names differing (Australia/Sydney vs Australia/Brisbane) does NOT mean the
// clocks differ — outside daylight saving they read identically. The Farhad mis-read
// (2026-09-03): the tool said "DIFFERS" off the names alone and the chat added an hour that did
// not exist for a September date. Every "same/different" claim now comes from this, per date.
function clockGapMins(iso, coachTz, leadTz) {
  const ms = Date.parse(iso);
  if (isNaN(ms) || !coachTz || !leadTz) return 0;
  const d = DateTime.fromMillis(ms);
  return d.setZone(leadTz).offset - d.setZone(coachTz).offset;
}
// Plain-English label for a clockGapMins value: "same clock" | "Sydney is 1h ahead of Brisbane".
function clockGapLabel(gapMins, coachTz, leadTz) {
  if (!gapMins) return 'same clock';
  const abs = Math.abs(gapMins);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  const span = m ? `${h}h ${m}m` : `${h}h`;
  return `${tzCity(leadTz)} is ${span} ${gapMins > 0 ? 'ahead of' : 'behind'} ${tzCity(coachTz)}`;
}
// Format a slot for the LinkedIn message in the lead's timezone, Guy's style: "Wed 1 July, 1:30 pm".
function fmtSlot(iso, tz) {
  const d = new Date(iso);
  const wd = d.toLocaleString('en-AU', { weekday: 'short', timeZone: tz });
  const day = d.toLocaleString('en-AU', { day: 'numeric', timeZone: tz });
  const mo = d.toLocaleString('en-AU', { month: 'long', timeZone: tz });
  const tm = d.toLocaleString('en-AU', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz }).toLowerCase();
  return `${wd} ${day} ${mo}, ${tm}`;
}

const AVAIL_MAX_DAYS = 35;         // bound the availability result (tokens) — ~7 working weeks. Raised from 14
                                   // (2026-07-20) alongside DAYS_TO_SCAN so the far end of the scan isn't clipped
                                   // before the offer horizon reaches it. Near-only results stay small (the near
                                   // window is <2 weeks); the larger payload only materialises on an explicit
                                   // far-week request, which is exactly when the coach wants to look that far.
const AVAIL_MAX_SLOTS_PER_DAY = 8;
const WEEKDAY_LOOKAHEAD_WEEKS = 2; // weeks past NEXT week a named-weekday request reaches (~3 weeks of that weekday)

// "Tuesday", "tue", 2 → luxon weekday numbers (Mon=1 … Sun=7). Null when nothing usable was given.
const WEEKDAY_NAMES = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 7 };
function parseWeekdays(input) {
  if (!input) return null;
  const list = Array.isArray(input) ? input : String(input).split(/[\s,/]+|\band\b|\bor\b/i);
  const out = new Set();
  for (const v of list) {
    const n = Number(v);
    if (Number.isInteger(n) && n >= 1 && n <= 7) { out.add(n); continue; }
    const k = String(v || '').trim().toLowerCase().slice(0, 3);
    if (WEEKDAY_NAMES[k]) out.add(WEEKDAY_NAMES[k]);
  }
  return out.size ? out : null;
}

// NAMED WEEKDAYS (Ashley Knowles, 2026-10-14: "let's find the next Tuesday or Wednesday" - both were
// full next week, and the panel stopped and handed him options instead of looking at the week
// after). The coach wants THAT weekday, not that week: keep only the named weekdays, look ahead
// through next week + WEEKDAY_LOOKAHEAD_WEEKS more, and say which nearer named days were full so
// the agent offers the FIRST clear one with a one-line reason. The nearness rule does not apply -
// looking further for the named day is the point.
function filterRequestedWeekdays(avail, prefs, wanted, { includeLunch, includeSoon, includeWeekends }) {
  const aTz = avail.yourTimezone || 'Australia/Brisbane';
  const window = offerWindowInfo(aTz);
  const horizon = DateTime.fromISO(window.farWeeksStart, { zone: aTz }).plus({ weeks: WEEKDAY_LOOKAHEAD_WEEKS }).toFormat('yyyy-MM-dd');
  const isWanted = (d) => wanted.has(DateTime.fromISO(String(d.date), { zone: aTz }).weekday);
  // Named weekend days are an explicit ask for a weekend, so they are not stripped.
  const namedWeekend = wanted.has(6) || wanted.has(7);
  const narrowed = { ...avail, days: (avail.days || []).filter((d) => isWanted(d) && String(d.date) < horizon) };
  const r = filterAvailability(narrowed, prefs, { includeLunch, includeSoon, includeWeekends: includeWeekends || namedWeekend, includeFarWeeks: true });
  const days = r.days.map((d) => (d.date >= window.farWeeksStart ? { ...d, laterWeek: true } : d));
  // Named days, from the notice date up to the first clear one, that had nothing to offer.
  const earliestDate = earliestOfferDate(aTz, prefs, includeSoon);
  const firstOpen = days.length ? days[0].date : horizon;
  const offered = new Set(days.map((d) => d.date));
  const full = narrowed.days
    .filter((d) => String(d.date) >= earliestDate && String(d.date) < firstOpen && !offered.has(d.date))
    .map((d) => ({ date: d.date, day: d.day, meetingCount: d.meetingCount || 0 }));
  const names = [...wanted].sort().map((n) => DateTime.fromObject({ weekday: n }).toFormat('cccc')).join(' / ');
  const lookAhead = days.length
    ? `The coach asked for a ${names}. Only ${names}s are below, looking ahead to ${horizon}. Offer the FIRST clear one (earliest date) - do not stop to ask whether to look further.`
      + (full.length ? ` These nearer ${names}s were full: ${full.map((d) => `${d.day} ${d.date}`).join(', ')} - say so in one plain line ("${full[0].day} is full, so the first clear one is ${days[0].day}").` : '')
      + ' Days marked laterWeek are beyond next week - never call them "next week".'
    : `The coach asked for a ${names}, and there is no clear ${names} up to ${horizon}. Tell the coach plainly and ask which to bend (another day, lunch, earlier or later hours).`;
  return { ...r, window, days, requestedWeekdays: names, lookAheadTo: horizon, fullRequestedDays: full, lookAhead };
}

/**
 * The one offer-time pipeline: raw availability → what an agent is ALLOWED to offer. Drops days
 * before the one-clear-day notice date (unless includeSoon), slots already past, slots outside
 * booking hours, and lunch-hold slots (unless includeLunch); flags days at/over the coach's
 * preferred daily load (busyDay) and days beyond next week (fallbackWeek); labels every surviving
 * slot with EXACTLY how it will read in the lead's timezone. Also returns `window` (today +
 * this-week/next-week boundaries in the coach's tz) so agents resolve "next week" from data.
 */
function filterAvailability(avail, prefs, { includeLunch = false, includeSoon = false, includeWeekends = false, includeFarWeeks = false, weekdays = null } = {}) {
  const wanted = parseWeekdays(weekdays);
  if (wanted) return filterRequestedWeekdays(avail, prefs, wanted, { includeLunch, includeSoon, includeWeekends });
  const eMin = hhmmToMin(prefs.earliestStart) ?? 0;
  const lMin = hhmmToMin(prefs.lastStart) ?? 24 * 60;
  const aTz = avail.yourTimezone || 'Australia/Brisbane';
  const leadTz = avail.leadTimezone || aTz;
  const aLen = prefs.meetingLengthMins || 30;
  const nowMs = Date.now();
  const earliestDate = earliestOfferDate(aTz, prefs, includeSoon);
  const maxPerDay = Number.isFinite(prefs.maxMeetingsPerDay) ? prefs.maxMeetingsPerDay : Infinity;
  const isWeekend = (dateStr) => { const wd = DateTime.fromISO(dateStr, { zone: aTz }).weekday; return wd === 6 || wd === 7; };
  const window = offerWindowInfo(aTz);
  const days = (avail.days || [])
    .filter((d) => String(d.date || '') >= earliestDate)
    // Weekdays only was a model-side rule until the live one-booking-door check (2026-07-06) showed
    // Sat/Sun slots offered to a chat that trusts "rules already applied" — now code, like the rest.
    .filter((d) => includeWeekends || !prefs.excludeWeekends || !isWeekend(d.date))
    // A person with their own week (prefs.weekHours) is checked per weekday; everyone else keeps the
    // proven display-string bounds. The gap between meetings needs the day's busy blocks (d.busy).
    .map((d) => ({ ...d, freeSlots: (d.freeSlots || []).filter((s) => Date.parse(s.time) > nowMs
      && (prefs.weekHours ? !bookingHoursProblem(s.time, aTz, prefs) : withinBounds(s, eMin, lMin))
      && !gapProblem(s.time, aLen, d.busy, prefs.bufferMins)
      && (includeLunch || !inLunch(s.time, aTz, prefs, aLen))) }))
    .filter((d) => d.freeSlots.length)
    // A HARD daily limit is the person's own choice (dailyLimitHard) - Guy's stays a preference, below.
    .filter((d) => !(prefs.dailyLimitHard && (d.meetingCount || 0) >= maxPerDay))
    .slice(0, AVAIL_MAX_DAYS)
    // DAILY LOAD IS A PREFERENCE, NOT A CAP (Guy 2026-07-10, after the hard version emptied next
    // week and pulled an offer a fortnight out — the Vikas mis-offer). Days at/over
    // maxMeetingsPerDay stay offerable, flagged busyDay so agents prefer lighter days, stack these
    // BEFORE reaching into fallback weeks, and tell the coach how loaded the day already is.
    // (The 2026-07-06 "6-meeting Thursday" hard-hide is superseded by this ladder.)
    .map((d) => ({ ...d, ...((d.meetingCount || 0) >= maxPerDay ? { busyDay: true } : {}), freeSlots: d.freeSlots.slice(0, AVAIL_MAX_SLOTS_PER_DAY).map((s) => ({ ...s, label: fmtSlot(s.time, leadTz) })) }));

  // NEARNESS RULE (Guy 2026-07-06, after a booking landed the week after next while nearer time
  // existed): the target window is THIS calendar week + NEXT. When the near window alone can fill
  // the options — counting slots on busy days too, since stacking a near day beats a far week —
  // later weeks don't appear at all; when it can't, later days are included but flagged
  // fallbackWeek so agents use them only to TOP UP. includeFarWeeks (the coach explicitly asks —
  // e.g. booking for after his holidays) lifts the rule. Note this deliberately outranks the
  // "least-busy days" bias, which otherwise pushes bookings toward the emptier far weeks.
  if (!includeFarWeeks) {
    const farStart = window.farWeeksStart;
    const near = days.filter((d) => d.date < farStart);
    const slotsWanted = prefs.slotsToOffer || 3;
    const nearSlotCount = near.reduce((n, d) => n + d.freeSlots.length, 0);
    if (nearSlotCount >= slotsWanted) {
      return { yourTimezone: avail.yourTimezone, leadTimezone: avail.leadTimezone, leadLocation: avail.leadLocation, leadTzDetected: avail.leadTzDetected, leadTzCandidates: avail.leadTzCandidates, leadTzAssumedNote: avail.leadTzAssumedNote, window, days: near };
    }
    return {
      yourTimezone: avail.yourTimezone,
      leadTimezone: avail.leadTimezone,
      leadLocation: avail.leadLocation,
      leadTzDetected: avail.leadTzDetected,
      leadTzCandidates: avail.leadTzCandidates,
      leadTzAssumedNote: avail.leadTzAssumedNote,
      window,
      days: days.map((d) => (d.date >= farStart ? { ...d, fallbackWeek: true } : d)),
    };
  }
  return { yourTimezone: avail.yourTimezone, leadTimezone: avail.leadTimezone, leadLocation: avail.leadLocation, leadTzDetected: avail.leadTzDetected, leadTzCandidates: avail.leadTzCandidates, leadTzAssumedNote: avail.leadTzAssumedNote, window, days };
}

/**
 * The one booking guard: refuse a clashing time unless explicitly confirmed (conscious double-
 * booking allowed), treat the lead's OWN "HOLD:" events as their reservation (not a clash), and
 * clear all the lead's holds once the booking lands. `deps` = test/caller injection.
 */
async function bookMeetingGuarded(coach, { startISO, durationMins, leadEmail, leadName, leadLinkedIn, confirmDoubleBook, confirmEmail, meetingLink }, deps = {}) {
  const clashesFor = deps.getClashesForISO || getClashesForISO;
  const book = deps.createBookingEvent || createBookingEvent;
  const clearHolds = deps.deleteOfferHolds || deleteOfferHolds;
  if (!leadEmail) return { ok: false, error: 'No lead email on file — add the lead\'s email before booking.' };
  // The ADDRESS guard (Craig Carolan, 2026-10-19). His invite went to "iscraig.carolan@infocus.com.au"
  // - a line break lost in capture glued "is" onto his address - and bounced four hours later with
  // nobody told. Two checks before any invite leaves, both the kind a human can act on at once:
  //   1. text glued to the FRONT of the address (the part before @ reads as the lead's name only once
  //      a short run of letters is cut off) - the human is shown both forms and asked;
  //   2. the receiving mail server says that exact mailbox does not exist (verification service;
  //      'unknown' lets the send through - only a definite no blocks).
  // Every door (claude.ai connector, the panel chat) books through here, so there is ONE place that
  // decides. confirmEmail:true is the human's explicit "yes, that address, as typed".
  if (!confirmEmail) {
    const { gluedPrefix, describeGluedPrefix } = require('../utils/emailGluedPrefix');
    const g = gluedPrefix(leadEmail, leadName);
    if (g.suspect) {
      return { ok: false, emailSuspect: true, suggestedEmail: g.suggested, error: `NOT booked. ${describeGluedPrefix(leadEmail, g)} If the human confirms "${leadEmail}" exactly as it is, call again with confirmEmail:true.` };
    }
    const { verifyMailbox, describeInvalidMailbox } = require('../utils/mailboxVerify');
    const v = await (deps.verifyMailbox || verifyMailbox)(leadEmail);
    if (v.state === 'invalid') {
      return { ok: false, emailSuspect: true, error: `NOT booked. ${describeInvalidMailbox(leadEmail, v)} If the human insists it is right, call again with confirmEmail:true.` };
    }
  }
  if (!confirmDoubleBook) {
    const clashes = (await clashesFor(coach.clientId, startISO, durationMins))
      .filter((c) => !isHoldForLead(c.summary, leadName));
    if (clashes.length) {
      return {
        ok: false,
        clash: true,
        clashes,
        error: `That time clashes with: ${clashes.map((c) => `${c.summary} (${c.display})`).join('; ')}. Tell the human and, if they still want it, call again with confirmDoubleBook:true.`,
      };
    }
  }
  const result = await book(coach, { startISO, durationMins, leadEmail, leadName, leadLinkedIn, meetingLink });
  if (result.ok && leadName) {
    // Offer resolved — clear the lead's manual holds. Fire-and-forget: cleanup must never fail a booking.
    Promise.resolve(clearHolds(coach, { leadName })).catch((e) => console.warn(`[wingguyCalendar] hold cleanup failed: ${e.message}`));
  }
  return result;
}

// ── Offer HOLDS (2026-07-06) ────────────────────────────────────────────────────────────────────
// An offered slot is a PROMISE nothing else records, so another booking (any door: panel, claude.ai
// chat, Calendly) can take it before the lead replies (the Rebecca/Mary Anne double-book). The
// AUTOMATIC hold experiment (propose_times creating holds) shipped and was PULLED the same afternoon
// (2026-07-06) — 8 HOLD blocks incl. duplicates piled up in half an hour; Guy's ruling: he creates
// "HOLD: <lead name>" events HIMSELF when a promise is worth protecting. Code still honours the
// convention: book_meeting ignores the lead's OWN holds (their pick must not clash with its own
// reservation) and clears ALL the lead's holds once their meeting books; holds carrying another
// lead's name are real clashes. Unused holds expire as their times pass.

const HOLD_PREFIX = 'HOLD:';

function holdTitle(leadName) {
  return `${HOLD_PREFIX} ${leadName || 'Lead'} (Wingguy offer - do not book over)`;
}

function isHoldSummary(summary) {
  return String(summary || '').trim().toUpperCase().startsWith(HOLD_PREFIX);
}

// A hold belonging to THIS lead (title carries the lead's name).
function isHoldForLead(summary, leadName) {
  const name = foldName(leadName);
  return !!name && isHoldSummary(summary) && foldName(summary).includes(name);
}

// Accents and case folded, so "Ramírez" on the record and "Ramirez" typed in a chat are one person.
function foldName(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
}

// Holds are read/written via the coach's WRITE provider (Nylas grant or a direct provider like Zoho),
// which returns event ids for delete. The Google service-account read is read-only and id-less, so a
// Google client falls back to their Nylas grant for holds. (De-nylas-ified: was hard-coded 'nylas',
// which would have forced a Zoho client's holds onto Nylas.)
function writeProviderForCoach(coach) {
  const p = coach && coach.calendarProvider ? String(coach.calendarProvider).trim().toLowerCase() : '';
  if (p && p !== 'google') return p; // nylas | zoho | …
  if (coach && coach.nylasGrantId) return 'nylas'; // provider unset/google but a grant exists → write via Nylas
  return p || 'nylas';
}
function coachForHolds(coach) {
  return { ...coach, calendarProvider: writeProviderForCoach(coach) };
}

/** Find this lead's HOLD events over the offer horizon. Throws on a read failure. */
async function findOfferHolds(coach, { leadName, windowDays = DAYS_TO_SCAN + 14 }) {
  const now = new Date();
  const end = new Date(now.getTime() + windowDays * 86400000);
  const { events, error } = await getMeetingsInWindow(coachForHolds(coach), now, end);
  if (error) throw new Error(`hold read failed: ${error}`);
  return (events || []).filter((e) => e.id && isHoldForLead(e.summary, leadName));
}

/** Delete all of this lead's HOLD events (offer resolved, superseded, or lapsed). Never throws. */
async function deleteOfferHolds(coach, { leadName }) {
  if (!leadName) return { removed: 0 };
  let holds = [];
  try {
    holds = await findOfferHolds(coach, { leadName });
  } catch (e) {
    console.warn(`[wingguyCalendar] deleteOfferHolds read failed for "${leadName}": ${e.message}`);
    return { removed: 0, error: e.message };
  }
  let removed = 0;
  for (const h of holds) {
    const r = await deleteCalendarEvent(coachForHolds(coach), h.id);
    if (r.ok) removed++;
    else console.warn(`[wingguyCalendar] hold delete failed (${h.id}): ${r.error}`);
  }
  return { removed };
}

// (createOfferHolds — the automatic hold writer — was REMOVED here 2026-07-06, same day it shipped.
// If auto-holds ever return, the git history of this file has the accumulate-and-dedupe version.)

// ── A hold ON REQUEST (2026-12-05) ──────────────────────────────────────────────────────────────
// Paul-Benjamin Ramírez agreed Thursday 1:30pm on LinkedIn but had given no email, so no invite
// could go. Guy asked his chat to "reserve the time without an email" and was told it could not:
// the only hold was one he typed into his diary himself. This is that hold, made for him - and it
// is NOT the July experiment coming back. That one held every slot Wingguy OFFERED, unasked. This
// runs only when the human asks, for ONE person and ONE time, and what stops the pile-up is in
// code: a new hold for a person REPLACES their earlier ones, so nobody ever has two.
// Same clash guard as a booking (own holds are not a clash; anything else needs an explicit yes).
// No guest, nobody emailed. book_meeting already treats it as the lead's reservation and clears it.
async function holdTimeGuarded(coach, { startISO, durationMins, leadName, confirmDoubleBook }, deps = {}) {
  const clashesFor = deps.getClashesForISO || getClashesForISO;
  const create = deps.createCalendarEvent || createCalendarEvent;
  const findHolds = deps.findOfferHolds || findOfferHolds;
  const remove = deps.deleteCalendarEvent || deleteCalendarEvent;
  const prefsFor = deps.getBookingPrefsFor || getBookingPrefsFor;
  const nowMs = deps.nowMs != null ? deps.nowMs : Date.now();
  const name = String(leadName || '').trim();
  if (!name) return { ok: false, error: 'a hold needs the person\'s name - it is how the booking later recognises the hold as theirs' };
  const startMs = Date.parse(startISO);
  if (!Number.isFinite(startMs)) return { ok: false, error: 'start time is not a valid ISO - take it from wingguy_check_time or wingguy_check_availability' };
  if (startMs <= nowMs) return { ok: false, error: 'that time is in the past' };
  const prefs = await prefsFor(coach.clientId);
  const len = Number(durationMins) > 0 ? Number(durationMins) : (prefs.meetingLengthMins || 30);
  const start = new Date(startMs).toISOString();
  const end = new Date(startMs + len * 60000).toISOString();

  if (!confirmDoubleBook) {
    const clashes = (await clashesFor(coach.clientId, start, len)).filter((c) => !isHoldForLead(c.summary, name));
    if (clashes.length) {
      return {
        ok: false, clash: true, clashes,
        error: `That time clashes with: ${clashes.map((c) => `${c.summary} (${c.display})`).join('; ')}. Tell the human and, if they still want it held, call again with confirm_double_book:true.`,
      };
    }
  }
  // Read the person's earlier holds BEFORE writing, so the new one can never be mistaken for an old
  // one. A failed read does not stop the hold - it only means nothing is replaced, and says so.
  let earlier = [];
  let readError = '';
  try { earlier = await findHolds(coach, { leadName: name }); } catch (e) { readError = e.message; }

  const title = holdTitle(name);
  const r = await create(coachForHolds(coach), {
    title,
    description: 'Held by Wingguy because you asked. No invite has gone to anyone. It clears itself when their meeting is booked.',
    startISO: start, endISO: end, attendees: [], notifyParticipants: false,
  });
  if (!r.ok) return { ok: false, error: `the calendar would not take the hold: ${r.error}` };

  let replaced = 0;
  for (const h of earlier) {
    if (h.id === r.eventId) continue;
    const d = await remove(coachForHolds(coach), h.id);
    if (d.ok) replaced++;
    else console.warn(`[wingguyCalendar] earlier hold not removed (${h.id}): ${d.error}`);
  }
  return { ok: true, eventId: r.eventId, title, start, end, durationMins: len, replaced, earlierLeft: earlier.length - replaced, readError };
}

// ── Reschedule / cancel a BOOKED meeting (2026-10-05) ───────────────────────────────────────────
// When a lead moves or cancels, Wingguy changes the calendar itself so no manual delete is left for
// the coach to remember (Meenakshi, 5 Oct: "can we do next Tuesday 3pm?"). A move UPDATES the
// existing event — one "updated" notice, same invite, same link/title/description — never
// delete-and-recreate. Safety, all in code:
//   - only an event that has THIS lead as a (non-self) attendee, by email, is ever a candidate —
//     so a HOLD (no guest), another lead's HOLD, or any unrelated event can never be touched;
//   - zero or several matches → stop and list; never guess;
//   - the confirmed call must name the exact event id the preview showed;
//   - the new time gets the same clash guard as book_meeting (incl. confirm-to-double-book), minus
//     the meeting's own current slot and the lead's own HOLDs.
// Reads and writes go through the coach's WRITE provider (same as holds) so events carry ids.

const MOVE_WINDOW_DAYS = DAYS_TO_SCAN + 42; // how far ahead "their next meeting" is looked for (~13 weeks)

function normEmail(e) { return String(e || '').trim().toLowerCase(); }

/** Pure: the events that are THIS lead's upcoming booked meetings. */
function matchLeadMeetings(events, { leadEmails, nowMs = Date.now() } = {}) {
  const want = new Set((leadEmails || []).map(normEmail).filter(Boolean));
  if (!want.size) return [];
  return (events || [])
    .filter((e) => e && e.id && !e.allDay && !isHoldSummary(e.summary))
    .filter((e) => Date.parse(e.start) > nowMs)
    .filter((e) => (e.attendees || []).some((a) => a && !a.self && want.has(normEmail(a.email))))
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

/** This lead's upcoming meetings — on `date` (YYYY-MM-DD, coach's tz) or across the move window. */
async function findLeadMeetings(coach, { leadEmails, date } = {}, deps = {}) {
  const read = deps.getMeetingsInWindow || getMeetingsInWindow;
  const tz = (coach && coach.timezone) || DEFAULT_TZ;
  const nowMs = deps.nowMs != null ? deps.nowMs : Date.now();
  let from; let to;
  if (date) {
    from = DateTime.fromISO(`${String(date).trim()}T00:00`, { zone: tz });
    if (!from.isValid) throw new Error(`"${date}" is not a date — use YYYY-MM-DD`);
    to = from.plus({ days: 1 });
  } else {
    from = DateTime.fromMillis(nowMs);
    to = from.plus({ days: MOVE_WINDOW_DAYS });
  }
  const { events, error } = await read(coachForHolds(coach), from.toJSDate(), to.toJSDate());
  if (error) throw new Error(`calendar read failed: ${error}`);
  return matchLeadMeetings(events, { leadEmails, nowMs });
}

// Exactly one meeting, or a reason why not. With eventId: that one (it must still be a match).
function pickLeadMeeting(matches, eventId) {
  if (eventId) {
    const ev = matches.find((m) => m.id === eventId);
    return ev ? { ev } : { reason: 'gone' };
  }
  if (!matches.length) return { reason: 'none' };
  if (matches.length > 1) return { reason: 'many' };
  return { ev: matches[0] };
}

/**
 * Move a lead's booked meeting. apply=false → a preview (nothing changes); apply=true → acts.
 * Returns { ok, applied, event, oldStart, oldEnd, newStart, newEnd, durationMins, clashes, reason?, matches?, error? }.
 */
async function rescheduleMeetingGuarded(coach, { leadEmails, leadName, date, eventId, newStartISO, durationMins, confirmDoubleBook, apply }, deps = {}) {
  const clashesFor = deps.getClashesForISO || getClashesForISO;
  const update = deps.updateCalendarEventTime || updateCalendarEventTime;
  const clearHolds = deps.deleteOfferHolds || deleteOfferHolds;
  const tz = (coach && coach.timezone) || DEFAULT_TZ;
  const nowMs = deps.nowMs != null ? deps.nowMs : Date.now();

  const newStartMs = Date.parse(newStartISO);
  if (!Number.isFinite(newStartMs)) return { ok: false, error: 'new start time is not a valid ISO — take it from wingguy_check_time or wingguy_check_availability' };
  if (newStartMs <= nowMs) return { ok: false, error: 'the new time is in the past' };

  const matches = await findLeadMeetings(coach, { leadEmails, date }, deps);
  const pick = pickLeadMeeting(matches, eventId);
  if (!pick.ev) return { ok: false, reason: pick.reason, matches };
  const ev = pick.ev;

  const oldLen = Math.round((Date.parse(ev.end) - Date.parse(ev.start)) / 60000);
  const len = Number(durationMins) > 0 ? Number(durationMins) : (oldLen > 0 ? oldLen : 30);
  const newStart = new Date(newStartMs).toISOString();
  const newEnd = new Date(newStartMs + len * 60000).toISOString();
  if (Date.parse(ev.start) === newStartMs && oldLen === len) {
    return { ok: false, event: ev, error: 'the meeting is already at that time — nothing to move' };
  }

  // The meeting's own current slot is not a clash with its new one, and neither are the lead's holds.
  const ownDisplay = formatInTz(ev.start, tz);
  const clashes = (await clashesFor(coach.clientId, newStart, len))
    .filter((c) => !isHoldForLead(c.summary, leadName))
    .filter((c) => !(c.summary === ev.summary && c.display === ownDisplay));

  const base = { event: ev, oldStart: ev.start, oldEnd: ev.end, newStart, newEnd, durationMins: len, clashes };
  if (!apply) return { ok: true, applied: false, ...base };
  if (clashes.length && !confirmDoubleBook) {
    return {
      ok: false, clash: true, ...base,
      error: `That time clashes with: ${clashes.map((c) => `${c.summary} (${c.display})`).join('; ')}. Tell the human and, if they still want it, call again with confirm_double_book:true.`,
    };
  }
  const r = await update(coachForHolds(coach), ev.id, { startISO: newStart, endISO: newEnd, calendarId: ev.calendarId, notifyParticipants: true });
  if (!r.ok) return { ok: false, ...base, error: `calendar update failed: ${r.error}` };
  for (const e of (leadEmails || []).filter(Boolean)) {
    require('./inviteLog').recordInvite(coach.clientId, { eventId: ev.id, guestEmail: e, guestName: leadName, kind: 'moved' });
  }
  if (leadName) {
    Promise.resolve(clearHolds(coach, { leadName })).catch((e) => console.warn(`[wingguyCalendar] hold cleanup failed: ${e.message}`));
  }
  return { ok: true, applied: true, provider: r.provider, ...base };
}

/** Cancel a lead's booked meeting. apply=false → preview; apply=true → deletes it, telling the lead where the provider can. */
async function cancelMeetingGuarded(coach, { leadEmails, leadName, date, eventId, apply }, deps = {}) {
  const del = deps.deleteCalendarEvent || deleteCalendarEvent;
  const clearHolds = deps.deleteOfferHolds || deleteOfferHolds;
  const matches = await findLeadMeetings(coach, { leadEmails, date }, deps);
  const pick = pickLeadMeeting(matches, eventId);
  if (!pick.ev) return { ok: false, reason: pick.reason, matches };
  const ev = pick.ev;
  const base = { event: ev, oldStart: ev.start, oldEnd: ev.end };
  if (!apply) return { ok: true, applied: false, ...base };
  const r = await del(coachForHolds(coach), ev.id, { notify: true, calendarId: ev.calendarId });
  if (!r.ok) return { ok: false, ...base, error: `calendar delete failed: ${r.error}` };
  if (leadName) {
    Promise.resolve(clearHolds(coach, { leadName })).catch((e) => console.warn(`[wingguyCalendar] hold cleanup failed: ${e.message}`));
  }
  return { ok: true, applied: true, provider: r.provider, notified: !!r.notified, ...base };
}

/* ---- "What's on my calendar?" (read-only listing) ------------------------
 * Distinct from the availability pipeline: that answers "when is he FREE" (and applies his booking
 * rules); this answers "what is actually ON his calendar". It reads through the SAME provider seam
 * booking uses (google | nylas | zoho), so it works for every tenant — a Zoho client gets their day
 * without needing a separate calendar connector in their Claude (which, for Zoho, can't exist).
 */

// Resolve a natural window ("today" / "tomorrow" / "this_week" / "next_week", or explicit dates) to
// an inclusive [startDate, endDate] in the COACH's own timezone. This lives here, in code, so a chat
// model never guesses today's date or does DST arithmetic — same rule the booking tools follow.
function resolveListWindow(tz, { range, date, endDate } = {}) {
  if (date) {
    const s = String(date).trim();
    return { startDate: s, endDate: String(endDate || s).trim() };
  }
  const today = todayInTz(tz);
  const t = DateTime.fromISO(`${today}T00:00`, { zone: tz });
  switch (String(range || 'today').trim().toLowerCase()) {
    case 'tomorrow': { const d = t.plus({ days: 1 }).toISODate(); return { startDate: d, endDate: d }; }
    case 'this_week': return { startDate: t.startOf('week').toISODate(), endDate: t.endOf('week').toISODate() };
    case 'next_week': { const n = t.plus({ weeks: 1 }); return { startDate: n.startOf('week').toISODate(), endDate: n.endOf('week').toISODate() }; }
    default: return { startDate: today, endDate: today };
  }
}

// List the coach's real events in a window. Returns { ok, events (time-ordered), provider, timezone,
// startDate, endDate } — display formatting is the caller's job.
async function listEventsForCoach(clientId, { range, date, endDate } = {}) {
  let info;
  try { info = await getCoachCalendarInfo(clientId); } catch (e) { return { ok: false, error: e.message }; }
  const tz = info.timezone || DEFAULT_TZ;
  const win = resolveListWindow(tz, { range, date, endDate });
  const s = DateTime.fromISO(`${win.startDate}T00:00`, { zone: tz });
  const e = DateTime.fromISO(`${win.endDate}T00:00`, { zone: tz });
  if (!s.isValid || !e.isValid) return { ok: false, error: 'dates must be YYYY-MM-DD', timezone: tz };
  if (e < s) return { ok: false, error: 'the end date is before the start date', timezone: tz };
  const r = await getMeetingsInWindow(
    coachForCalendar(info),
    s.toISO(),
    e.plus({ days: 1 }).toISO(), // exclusive end = midnight starting the day AFTER endDate
    // Listing is the ONE surface that wants all-day events (a "Leave" day IS on the calendar);
    // availability/clash paths keep dropping them so they never blanket-block slots.
    { includeAllDay: true },
  );
  if (r.error) return { ok: false, error: r.error, provider: r.provider, timezone: tz, ...win };
  const events = (r.events || []).slice().sort((a, b) => new Date(a.start) - new Date(b.start));
  return { ok: true, events, provider: r.provider, timezone: tz, ...win };
}

module.exports = {
  bookingHoursProblem,
  gapProblem,
  scanHoursFor,
  getAvailabilityForCoach, createBookingEvent, bookingAttendees, checkProposedTime, getClashesForISO, clashingSlots, overlappingEvents, buildDaysFromBusy, meetingPlatformLabel,
  deleteOfferHolds, findOfferHolds, holdTimeGuarded, isHoldForLead, isHoldSummary, holdTitle,
  // reschedule / cancel a booked meeting (2026-10-05)
  matchLeadMeetings, findLeadMeetings, rescheduleMeetingGuarded, cancelMeetingGuarded,
  formatInTz, wallClockToISO,
  // shared offer-time pipeline + booking guard (used by the panel agent AND the connector tools)
  filterAvailability, parseWeekdays, bookMeetingGuarded, fmtSlot, tzCity, clockGapMins, clockGapLabel, inLunch, hhmmToMin, minutesInTz, earliestOfferDate, dateStrInTz, isWeekendInTz, firstFarWeekDate, offerWindowInfo,
  // read-only calendar listing (provider-agnostic) + its display helper
  listEventsForCoach, resolveListWindow, timeOnlyInTz,
  // coach calendar identity (roster fields incl. multi-calendar read/write scope) — for setup/check scripts
  getCoachCalendarInfo, providerForInfo, coachForCalendar,
};
