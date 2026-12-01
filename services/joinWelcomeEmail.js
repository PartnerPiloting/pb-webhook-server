// The welcome email a new joiner gets (drafted into Guy's mailbox by joinProvisioningService's
// draft_welcome step - Guy reads it and sends it).
//
// Rewritten 1 Dec 2026 from Courtney Ives' welcome. The old draft asked every joiner to "hit reply
// with a couple of times this week" - wrong for anyone already booked, which is most of them (Guy
// books the first session on the sales call). Now:
//   - the login link;
//   - the whole road: the eight stops from content/client-journey.json (the one list - same names
//     and order as the portal), each linking to its own section of knowaguy.com.au/your-first-weeks;
//   - why Reconnect comes first;
//   - a head start for the techy: three things they can do on their own (connect, key, setup page);
//   - the first session: its date and time when it is already in Guy's calendar, otherwise ask for
//     times;
//   - what to have ready, and the What Wingguy can do page.
// Shell: the email-html-format instruction (Arial 14px, line-height 1.4, #333333, 8px margins,
// links #1155CC, "Cheers," + "(I know a) Guy").

const { DateTime } = require('luxon');

const SITE = 'https://knowaguy.com.au';
const P = 'font-family:Arial, Helvetica, sans-serif;font-size:14px;line-height:1.4;color:#333333;margin:0 0 8px;';
const LIST = `${P}padding-left:22px;`;
const A = 'color:#1155CC;';

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
const link = (href, text) => `<a href="${esc(href)}" style="${A}"><b>${esc(text)}</b></a>`;

// "Wednesday 2 December, 10 to 11am" / "Thursday 3 December, 9:30 to 10am"
function clock(dt, withMeridiem) {
  const h = dt.hour % 12 || 12;
  const m = dt.minute ? `:${String(dt.minute).padStart(2, '0')}` : '';
  return `${h}${m}${withMeridiem ? (dt.hour < 12 ? 'am' : 'pm') : ''}`;
}
function sessionWhen(meeting, tz) {
  if (!meeting || !meeting.start) return null;
  const s = DateTime.fromISO(meeting.start, { zone: tz });
  if (!s.isValid) return null;
  const e = meeting.end ? DateTime.fromISO(meeting.end, { zone: tz }) : null;
  const day = s.toFormat('cccc d LLLL');
  if (!e || !e.isValid) return `${day}, ${clock(s, true)}`;
  const sameHalf = (s.hour < 12) === (e.hour < 12);
  return `${day}, ${clock(s, !sameHalf)} to ${clock(e, true)}`;
}

/**
 * Build the welcome email.
 * @param {object} o
 *   firstName, portalUrl (with token), setupUrl (portal /my-wingguy/setup with token),
 *   connectUrl (portal /setup?token=...#connect-claude - the box with their own link and Copy button),
 *   meeting  - the first session if already booked ({start, end} ISO) or null,
 *   timezone - the coach's (the session is shown in it), journey - content/client-journey.json
 * @returns {{subject: string, html: string}}
 */
function buildWelcomeEmail({ firstName, portalUrl, setupUrl, connectUrl, meeting, timezone = 'Australia/Brisbane', journey }) {
  const j = journey || require('../content/client-journey.json');
  const first = firstName || 'there';
  const when = sessionWhen(meeting, timezone);

  const stops = (j.stops || []).map((s) => `<li style="margin:0 0 5px;">${link(`${SITE}/your-first-weeks#${s.key}`, s.name)} - ${esc(s.line.replace(/\.$/, ''))}. <i>${esc(s.when)}.</i></li>`).join('\n');

  const html = [
    `<div style="font-family:Arial, Helvetica, sans-serif;font-size:14px;line-height:1.4;color:#333333;">`,
    `<p style="${P}">Hi ${esc(first)},</p>`,
    `<p style="${P}">Welcome aboard - your workspace is built and ready.<br>Your own login: ${link(portalUrl, 'portal.knowaguy.com.au')}<br>Keep that link safe - it's your key to everything, so save it in your password manager if you use one.</p>`,
    `<p style="${P}"><b>Here's the whole road - eight stops over a few weekly sessions.</b> Each one links to what it means and what we'll be doing:</p>`,
    `<ol style="${LIST}">`,
    stops,
    '</ol>',
    `<p style="${P}"><b>Why that order</b><br>We start with the people who already know you. Over the years you've had hundreds of LinkedIn conversations that simply stopped - they said yes once, so a reply from them is far more likely than from a stranger. And there's nothing to set up first - one click in our first session, and they're waiting for you by the second.<br>Linked Helper comes last on purpose. It's the fiddliest piece, and by then you'll know exactly who you're after and how you want to talk to them - so the people it brings in land on a system you already use every day.</p>`,
    `<p style="${P}"><b>If you'd like a head start</b><br>There's a lot here, and none of it is homework - we'll do it all together. But if you're comfortable with this kind of thing and want to get ahead, these three can be done on your own:</p>`,
    `<ul style="${LIST}">`,
    `<li style="margin:0 0 6px;">${link(connectUrl || `${SITE}/connect-wingguy`, 'Connect Wingguy to Claude')} - about five minutes. This opens your own link, ready to copy, with <a href="${SITE}/connect-wingguy" style="${A}">the steps, with pictures</a>.<br>If you only do one, make it this one - it's stop 1, and everything else hangs off it.</li>`,
    `<li style="margin:0 0 6px;">${link(`${SITE}/your-claude-key`, 'Set up your Claude key')} - about fifteen minutes, most of it on Anthropic's website.</li>`,
    `<li style="margin:0 0 6px;">${link(setupUrl, 'Tell Wingguy about you')} - about ten minutes. How you write, and what you do.</li>`,
    '</ul>',
    `<p style="${P}">Get one done and we're off to a flying start. Get stuck on one and just leave it - that's what our first session is for.</p>`,
    when
      ? `<p style="${P}"><b>Our first session, ${esc(when)} - please have ready:</b></p>`
      : `<p style="${P}"><b>Our first session</b><br>Hit reply with a couple of times this week that suit you, and I'll book it in. On the day, please have ready:</p>`,
    `<ul style="${LIST}">`,
    '<li style="margin:0 0 5px;">Your laptop or desktop, not your phone.</li>',
    '<li style="margin:0 0 5px;">Claude, on your paid plan, signed in at claude.ai.</li>',
    '<li style="margin:0 0 5px;">LinkedIn, signed in on the same browser.</li>',
    '</ul>',
    `<p style="${P}"><b>If you want the full picture:</b></p>`,
    `<ul style="${LIST}">`,
    `<li style="margin:0 0 6px;">${link(`${SITE}/what-wingguy-can-do`, 'What Wingguy can do')}<br>The whole thing in ten steps - the map at the top takes thirty seconds.</li>`,
    '</ul>',
    `<p style="${P}">Cheers,<br>(I know a) Guy</p>`,
    '</div>',
  ].join('\n');

  return {
    subject: when ? 'Welcome aboard - the road ahead, and our first session' : 'Welcome aboard - your login and the road ahead',
    html,
  };
}

module.exports = { buildWelcomeEmail, sessionWhen };
