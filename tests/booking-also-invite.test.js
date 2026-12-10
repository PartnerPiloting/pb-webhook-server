/**
 * "Booking Also Invite" - the member's own other address on every booking (10 Dec 2026).
 *
 * Gap closed: a member who keeps client email out of Wingguy connects a SECOND mailbox, bookings are
 * written to that mailbox's calendar, and their main diary never heard about the meeting. The
 * per-client `Booking Also Invite` field puts their main address on every booking as a guest.
 * The other half matters as much: that address is the MEMBER, so every calendar read drops it from
 * attendees - otherwise "who is this meeting with?" would answer with the member's own address.
 *
 * Run: node tests/booking-also-invite.test.js
 */
const assert = require('assert');
const { alsoInviteEmails, stripAlsoInvite } = require('../services/calendarProvider');
const { bookingAttendees } = require('../services/wingguyCalendar');

let failures = 0;
const check = (name, fn) => { try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failures++; console.error(`  ✗ ${name}\n    ${e.message}`); } };

console.log('alsoInviteEmails() - reading the field:');
check('blank -> none (behaviour unchanged)', () => assert.deepStrictEqual(alsoInviteEmails({}), []));
check('null coach -> none', () => assert.deepStrictEqual(alsoInviteEmails(null), []));
check('one address, lower-cased and trimmed', () =>
  assert.deepStrictEqual(alsoInviteEmails({ bookingAlsoInvite: '  Main@Firm.com.au ' }), ['main@firm.com.au']));
check('comma, semicolon, space and newline all separate', () =>
  assert.deepStrictEqual(alsoInviteEmails({ bookingAlsoInvite: 'a@x.com, b@x.com;c@x.com\nd@x.com' }), ['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com']));
check('junk that is not an address is ignored', () =>
  assert.deepStrictEqual(alsoInviteEmails({ bookingAlsoInvite: 'yes, main@firm.com.au, n/a' }), ['main@firm.com.au']));
check('duplicates collapse', () =>
  assert.deepStrictEqual(alsoInviteEmails({ bookingAlsoInvite: 'a@x.com, A@X.com' }), ['a@x.com']));
check('the connected mailbox itself is never added (it is already the organiser)', () =>
  assert.deepStrictEqual(alsoInviteEmails({ clientEmailAddress: 'new@firm.com.au', bookingAlsoInvite: 'new@firm.com.au, main@firm.com.au' }), ['main@firm.com.au']));

console.log('\nbookingAttendees() - who goes on the invite:');
check('no field -> the lead only, exactly as before', () =>
  assert.deepStrictEqual(bookingAttendees({ clientName: 'Pat' }, 'lead@other.com', 'Lee'), [{ email: 'lead@other.com', name: 'Lee' }]));
check('field set -> lead first, then the member\'s main address', () =>
  assert.deepStrictEqual(
    bookingAttendees({ clientName: 'Pat', bookingAlsoInvite: 'main@firm.com.au' }, 'lead@other.com', 'Lee'),
    [{ email: 'lead@other.com', name: 'Lee' }, { email: 'main@firm.com.au', name: 'Pat' }]));
check('an also-invite address that IS the lead is not repeated', () =>
  assert.strictEqual(bookingAttendees({ bookingAlsoInvite: 'Lead@Other.com' }, 'lead@other.com', 'Lee').length, 1));

console.log('\nstripAlsoInvite() - reading a calendar back:');
const coach = { clientEmailAddress: 'new@firm.com.au', bookingAlsoInvite: 'main@firm.com.au' };
const events = [
  { summary: 'Lee & Pat', attendees: [
    { email: 'lead@other.com', self: false },
    { email: 'Main@Firm.com.au', self: false },
    { email: 'new@firm.com.au', self: true },
  ] },
  { summary: 'No attendees key' },
];
const out = stripAlsoInvite(events, coach);
check('the member\'s main address is gone from attendees', () =>
  assert.deepStrictEqual(out[0].attendees.map((a) => a.email), ['lead@other.com', 'new@firm.com.au']));
check('so the only non-self attendee left is the lead', () =>
  assert.deepStrictEqual(out[0].attendees.filter((a) => !a.self).map((a) => a.email), ['lead@other.com']));
check('an event with no attendees is passed through untouched', () => assert.strictEqual(out[1], events[1]));
check('the caller\'s own array is not changed', () => assert.strictEqual(events[0].attendees.length, 3));
check('no field -> events returned as they are', () => assert.strictEqual(stripAlsoInvite(events, {}), events));

if (failures) { console.error(`\n${failures} FAILED`); process.exit(1); }
console.log('\nAll passed.');
