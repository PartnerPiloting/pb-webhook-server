// routes/marketingRoutes.js
//
// The public "I Know A Guy" marketing site.
//   GET /home   -> the homepage (preview path while we build)
//
// Sits alongside the one-pager library (routes/onePagerRoutes.js, /series):
// the homepage owns the WHY and earns the conversation; /series is the depth
// behind the link. Same server, same domain, one home for the writing — which
// is what settles the old "WordPress vs pb-webhook-server" library question.
//
// The page body lives in content/site/homepage.html (plain HTML, authored as
// the design mockup) so copy edits never touch this file. Read once at boot,
// with a re-read when NODE_ENV !== 'production' so local edits show up on
// refresh.
//
// NOTE: this mounts at /home, NOT /. The root route is still the old dev
// index; flipping / over to this page is a deliberate later step, once Guy
// has signed off on the live rendering.

const fs = require('fs');
const path = require('path');
const express = require('express');
const { createLogger } = require('../utils/contextLogger');
const enquiries = require('../services/siteEnquiryStore');

const logger = createLogger({ runId: 'SYSTEM', clientId: 'SYSTEM', operation: 'marketing_site' });

// Where "someone got in touch" lands. Falls back to the Gmail sending identity
// so a missing env var can never silently swallow a warm enquiry.
function notifyAddress() {
  return (process.env.SITE_ENQUIRY_TO || process.env.GMAIL_FROM_EMAIL || 'guyralphwilson@gmail.com').trim();
}

// A checkbox arrives as true from JSON but as the string "on" from a plain
// form post, so both have to count.
function isTruthy(v) {
  return v === true || v === 'true' || v === 'on' || v === '1';
}

// Fire-and-forget: the visitor's response never waits on Gmail, and a mail
// failure never fails the request — the row is already safely stored.
function notifyGuy({ id, kind, name, email, referrer, note, alsoSubscribe }) {
  const isEnquiry = kind === 'enquiry';
  const who = name ? `${name} <${email}>` : email;
  const subject = isEnquiry
    ? `I Know A Guy - enquiry from ${name || email}`
    : `I Know A Guy - new series subscriber: ${email}`;
  const lines = isEnquiry
    ? [
      `${who} would like a chat.`,
      '',
      `Referred by: ${referrer || '(not said)'}`,
      '',
      note ? `They said:\n${note}` : 'They left no note.',
      '',
      alsoSubscribe ? 'They also asked for the series.' : 'They did not ask for the series.',
      '',
      'Hit Reply to answer them directly - a few times that might suit.',
    ]
    : [`${who} asked for the series by email.`];

  let gmail;
  try {
    gmail = require('../services/gmailApiService');
  } catch (err) {
    logger.error(`[site] gmail service unavailable: ${err && err.message}`);
    return;
  }

  gmail.sendTextEmail({
    to: notifyAddress(),
    subject,
    text: lines.join('\n'),
    fromName: 'I Know A Guy',
    // Hitting Reply goes straight to the person who got in touch.
    replyTo: email || undefined,
  })
    .then(() => enquiries.markNotified(id))
    .catch((err) => logger.error(`[site] notification email failed (row ${id} is safe): ${err && err.message}`));
}

// The site's pages. Each body lives in content/site/ (plain HTML, authored as
// the design mockup) so copy edits never touch this file; each page carries its
// own title/description for the head. Same read-once-in-production caching.
const PAGES = {
  homepage: {
    file: 'homepage.html',
    title: 'I Know A Guy - Network building, rethought',
    description:
      'Network building, rethought. Choose who belongs in your network, reach out like a human, '
      + 'and let the grind be handled - so the part that actually matters fits inside a normal week.',
  },
  // The working-day page: Guy's day told flat, chronologically. ONE page,
  // every entrance - the homepage's begin-with-the-end dare, the post-demo
  // follow-up send, and forwarding. (Was born as /what-you-just-saw, the
  // post-demo framing; the dare made it the shared destination, so the title
  // went neutral and the old URL 301s here.)
  day: {
    file: 'a-day-in-the-life.html',
    title: 'A day in the life - I Know A Guy',
    description:
      'A working day with the machinery running - introductions drafted from one sentence, '
      + 'mornings that brief you, bookings that book themselves. Told flat, exactly as it happens.',
  },
  // The joining page (Stripe cutover stage 3): the plain version of what a new
  // member is saying yes to - the two fears dissolved, the road map, the money,
  // and the one button into Stripe Checkout. Written to serve both the person
  // who already said yes on a call and the person who asked "send me something
  // on the pricing". ?ref=<Client ID> carries an introducer through to checkout.
  join: {
    file: 'join.html',
    title: 'Joining - I Know A Guy',
    description:
      'What you are saying yes to, plainly: what it makes possible, the road we build in order, '
      + 'what it costs, and what happens in the first 24 hours.',
  },
  // The private network builder join (Guy, 14 Oct 2026): $30/month, no set-up fee, everything a
  // full member gets. Sent by link to the builders Guy invites - never linked from anywhere, and
  // noindex so it can't be found by search. See services/builderPlan.js.
  joinBuilder: {
    file: 'join-builder.html',
    title: 'Joining as a network builder - I Know A Guy',
    description: 'The network builder membership - $30 a month, everything included.',
    noindex: true,
  },
  // The three Binary Lane screens a client meets when they buy their Linked
  // Helper machine, with the SSH key to paste. Linked from the playbook topic
  // "Your Linked Helper machine", which their own Claude reads out - the chat
  // does the walking, this page is for the two or three moments where having
  // seen the screen first helps. Every shot is dated in its caption on purpose:
  // a stale picture of somebody else's site is worse than no picture, because
  // people believe the image over the words.
  machine: {
    file: 'your-machine.html',
    title: 'Your Linked Helper machine - I Know A Guy',
    description:
      'The three Binary Lane screens worth seeing before you meet them - choosing the machine, '
      + 'adding the key so Guy can build it, and the one number to send back.',
  },
  // Getting INTO the machine once it is built, by web link (29 Sep 2026): the link, the emailed
  // code, the two sign-ins, then leaving the machine to finish its own setup. Sent by link in the
  // email that gives a client their machine link. Written so the client needs nobody - which is
  // why it says what they will SEE while the machine works (Linked Helper closing and reopening),
  // the one moment somebody would otherwise stop and ask. Pictures never show a client's name.
  openMachine: {
    file: 'open-your-machine.html',
    title: 'Getting into your Linked Helper machine - I Know A Guy',
    description:
      'Open your link, type the code from your email, sign in to Linked Helper and LinkedIn - '
      + 'then the machine finishes setting itself up. About ten minutes, with pictures.',
  },
  // The ONE campaign, and why only one (30 Sep 2026). For a new client it is the explanation of
  // what their machine is doing; for the clients who remember score-first-then-invite it is the
  // explanation of what changed, in a boxed note of its own. It also says the campaign on the
  // machine is a TEMPLATE of Guy's own and is gone through with him before it starts - the
  // template carries his invitation note and his name. No screenshot of a campaign on purpose:
  // a real one shows real people's names.
  campaign: {
    file: 'your-campaign.html',
    title: 'One campaign, and the message that matters - I Know A Guy',
    description:
      'One campaign invites everyone in your search and scores whoever accepts. '
      + 'Your part is the thank-you - Thanks for Connecting, best first.',
  },
  // Buying the Linked Helper licence (8 Oct 2026): every new client meets this when their 14-day
  // trial ends. Standard for 12 months, Guy's promo code, and a loud warning not to press Proceed to
  // Payment before the code is in - LH's promo box sits below the fold of its own window. Says that
  // a licence bought during the trial switches itself on when the trial ends, and that Standard
  // cannot become Pro until it runs out. Screenshots dated; Guy's own account details cropped out.
  licence: {
    file: 'your-licence.html',
    title: 'Buying your Linked Helper licence - I Know A Guy',
    description:
      'Standard for 12 months, the 45% annual discount plus 10% off with the promo code - '
      + 'where to click, and the one button not to press too early.',
  },
  // The client's own Claude (Anthropic API) key (13 Oct 2026): the six console steps - credit,
  // a "Wingguy" workspace, a spend limit on it, the key, then paste it into the portal's Your
  // Claude Key box. Linked from the playbook topic YOUR CLAUDE KEY and sent by link in the setup
  // email. No screenshots on purpose: the console moves its buttons and a stale picture misleads.
  claudeKey: {
    file: 'your-claude-key.html',
    title: 'Setting up your Claude key - I Know A Guy',
    description:
      'The drafting inside LinkedIn and your overnight follow-ups run on a key that is yours, '
      + 'under a spend limit you choose. Six steps, about fifteen minutes.',
  },
  // Adding the Wingguy connector to the client's own Claude (17 Oct 2026): what a connector is,
  // where the link lives in the portal, the five clicks in claude.ai, and the two things that go
  // wrong. Linked from the hub's "Connect Wingguy to your Claude" box for anyone doing it without
  // Guy on the call. No screenshots, same reason as the key page: claude.ai moves its buttons.
  connect: {
    file: 'connect-wingguy.html',
    title: 'Connect Wingguy to Claude - I Know A Guy',
    description:
      'One link, pasted once into Claude, and Wingguy is in every chat. '
      + 'Three steps with pictures, about five minutes.',
  },
  // Installing the browser extension, every screen pictured (1 Dec 2026, Guy: "this is often where
  // we come unstuck"). A Windows | Mac switch on the page; the download itself stays in the portal.
  install: {
    file: 'install-wingguy.html',
    title: 'Installing the Wingguy extension - I Know A Guy',
    description:
      'The small add-on that puts Wingguy inside your LinkedIn messaging. Six steps with pictures, '
      + 'Windows or Mac, about two minutes.',
  },
  // The client's link library (17 Oct 2026): where links are set up (the setup page for the
  // plain ones, Claude for any with a "when"), copy-ready examples of what to type, and why a
  // link needs a when. Mirrors the playbook topic YOUR LINKS; linked from the hub's "Your links"
  // row and from under the setup page's "Anything else you send people" box.
  links: {
    file: 'your-links.html',
    title: 'Your links - what Wingguy sends, and when - I Know A Guy',
    description:
      'Your articles, decks and pages go out at the moment you choose, not all at once. '
      + 'You add them in Claude, in your own words.',
  },
  // A made-up introduction email in the real introduction-emails-html layout.
  // Linked as a "Picture:" from the playbook topic "The inner circle" - the
  // chat can only send text, so this is where a client sees what one looks like.
  introExample: {
    file: 'introduction-example.html',
    title: 'What an introduction looks like - I Know A Guy',
    description: 'One line in a chat, and this is the draft waiting in your mailbox - a two-sided introduction, names made up, layout real.',
  },
  // A clickable copy of the portal Follow-Ups screen with made-up people (real
  // leads' circumstances must never appear on a public page). Linked from the
  // day page's morning section and from series email "reason-to-follow-up".
  // Three made-up new connections: the bulk thank-you everyone sends beside the
  // Wingguy draft, plus a copy of the worklist. Linked as a "Picture:" from the
  // playbook topic THANKS FOR CONNECTING and from series email #8.
  thanksExample: {
    file: 'thanks-for-connecting-example.html',
    title: 'Thanks for connecting, done properly - I Know A Guy',
    description: 'Three new connections: the message everyone sends, and the one Wingguy drafted in about twenty seconds. Names made up, drafts real in style.',
  },
  followupsExample: {
    file: 'follow-ups-example.html',
    title: 'Your follow-ups, already sorted - I Know A Guy',
    description: 'A clickable example of the Wingguy Follow-Ups screen - every morning, who is owed a reply, what to do about it, and the message drafted. Names made up, screen real.',
  },
  // "Go through my inbox" (2 Nov 2026): the one setup step clients miss (a line in their Claude
  // Preferences, or Claude uses its own Gmail connection) boxed at the top with two dated
  // screenshots - Guy's own preference lines blurred - then a made-up run of the chat. Linked
  // from the client announcement email. Names invented; Claude's words follow wingguyInboxMcp.js.
  inboxExample: {
    file: 'inbox-example.html',
    title: 'Your inbox, one thing at a time - I Know A Guy',
    description: 'Say "go through my inbox" and Wingguy clears what needs nothing from you, then takes you through the rest one by one. The two-minute setup, and a made-up run.',
  },
  rejoinThanks: {
    file: 'rejoin-thanks.html',
    title: 'Welcome back - I Know A Guy',
    description: 'Payment done - your account switches back on by itself.',
  },
  joinThanks: {
    file: 'join-thanks.html',
    title: 'Welcome aboard - I Know A Guy',
    description: 'Payment done - here is exactly what happens in the next 24 hours.',
  },
  // The cost-and-worth page, sent by link after a conversation - it answers
  // "what does it cost" for someone who has already seen the thing working.
  // Deliberately has NOTHING to click: /join is the door, this is the case for
  // walking through it, and mixing the two turns a considered read into a
  // sales page. Wears the one-pager shell rather than the homepage palette
  // because it goes out alongside /series/nodes and reads as a letter.
  numbers: {
    file: 'the-numbers.html',
    title: 'The numbers - I Know A Guy',
    description:
      'What it costs and what it is worth - the price, the tools it runs on, and why a network '
      + 'that produces its own work beats renting a room in somebody else\'s.',
  },
  // The longer "who's the guy" - the bus at 22, the companies, the why - with
  // the real photos that used to live on the old Australian Side Hustles
  // About page (that page dies when the ASH domain redirects here). Reached
  // only by the quiet "more on this" link under the homepage portrait: the
  // front page keeps its three paragraphs, the depth sits behind the link.
  guy: {
    file: 'guy.html',
    title: 'Who\'s the guy? - I Know A Guy',
    description:
      'The longer version - a 1948 double-decker bus at 22, two companies built with my brother, '
      + 'and why wealth was never the money.',
  },
  // The two legal pages. Written plainly, in Guy's voice, because a visitor
  // may actually read them - but they exist first because Google requires a
  // privacy policy and terms link on an authorised domain before it will let
  // our own OAuth app (the rclone client_id the Linked Helper backups upload
  // with) be published. Linked from each other and from nowhere else yet.
  privacy: {
    file: 'privacy.html',
    title: 'Privacy policy - I Know A Guy',
    description: 'What this site collects, what it is used for, and how to reach Guy about it.',
  },
  terms: {
    file: 'terms.html',
    title: 'Terms of use - I Know A Guy',
    description: 'The short terms for using this site.',
  },
  // The two-minute reminder linked from the top of every Monday campaign-numbers email (5 Nov 2026):
  // search -> link to Wingguy -> Linked Helper collects and invites -> webhook -> Thanks for Connecting.
  howWorks: {
    file: 'how-campaigns-work.html',
    title: 'How your campaign works - I Know A Guy',
    description: 'The whole campaign on one page: your search, Linked Helper, the webhook, your database - and how to top up.',
    noindex: true,
  },
  // Choosing who to invite and copying the search link - a different skill from topping up.
  pickPeople: {
    file: 'pick-your-people.html',
    title: 'Picking your people on LinkedIn - I Know A Guy',
    description: 'How to build the LinkedIn or Sales Navigator search your campaign invites, and copy its link.',
    noindex: true,
  },
  // The top-up form itself - rendered by hand (it knows who it is for), never by servePage.
  topUp: {
    file: 'top-up.html',
    title: 'Top up your campaign - I Know A Guy',
    description: 'Paste a LinkedIn or Sales Navigator search link and Wingguy adds the people to your campaign.',
    noindex: true,
  },
};

const cachedBodies = {};

function loadBody(page) {
  const key = page.file;
  if (cachedBodies[key] && process.env.NODE_ENV === 'production') return cachedBodies[key];
  try {
    cachedBodies[key] = fs.readFileSync(path.join(__dirname, '..', 'content', 'site', page.file), 'utf8');
  } catch (err) {
    logger.error(`[site] could not read ${page.file}: ${err && err.message}`);
    cachedBodies[key] = '<p>The page is temporarily unavailable.</p>';
  }
  return cachedBodies[key];
}

function fullPage(body, host, { title, description, noindex }) {
  // Index the real domain; never the onrender.com hostname. Doing it by host
  // rather than a flag means pointing the domain is the ONLY step — there's no
  // "remember to turn indexing on" left lying around, and no risk of the
  // preview hostname competing with the real site in search results.
  const isPreview = !host || /onrender\.com$/i.test(String(host).split(':')[0]);
  const robots = isPreview || noindex
    ? '<meta name="robots" content="noindex, nofollow">'
    : '';
  return `<!doctype html>
<html lang="en-AU">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${robots}
<title>${title}</title>
<meta name="description" content="${description}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:type" content="website">
<style>
  html { -webkit-text-size-adjust: 100%; }
  body { margin: 0; }
</style>
</head>
<body>
${body}
</body>
</html>`;
}

module.exports = function mountMarketingSite(app) {
  const router = express.Router();

  // "/" is the public homepage. /home stays as an alias so any link already
  // shared keeps working.
  const servePage = (page) => (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    // The page is cheap to render and its CSS is inline, so a cached copy hides
    // every change until it expires — which reads as "the deploy didn't work".
    // Revalidate each time: the browser still gets a 304 when nothing changed.
    res.setHeader('Cache-Control', 'no-cache');
    return res.end(fullPage(loadBody(page), req.get('host'), page));
  };

  router.get('/', servePage(PAGES.homepage));
  router.get('/home', servePage(PAGES.homepage));
  router.get('/a-day-in-the-life', servePage(PAGES.day));
  // The page's original URL - keep any link already sent working forever.
  router.get('/what-you-just-saw', (req, res) => res.redirect(301, '/a-day-in-the-life'));

  // Joining (Stripe cutover stage 3). GET /join is the page; the button POSTs
  // to /site/join/checkout, which creates a Stripe Checkout session ($250
  // joining fee on the first invoice + $150/month subscription) and redirects
  // to Stripe's own hosted payment page. Prices are found by lookup key and
  // created on first use, so nothing has to be pre-clicked in the dashboard.
  router.get('/join', servePage(PAGES.join));
  router.get('/join/thanks', servePage(PAGES.joinThanks));
  router.get('/join/builder', servePage(PAGES.joinBuilder));
  // Sent by link, never linked from the site's own navigation.
  router.get('/the-numbers', servePage(PAGES.numbers));
  router.get('/your-machine', servePage(PAGES.machine));
  router.get('/open-your-machine', servePage(PAGES.openMachine));
  router.get('/your-campaign', servePage(PAGES.campaign));
  router.get('/your-licence', servePage(PAGES.licence));
  router.get('/your-claude-key', servePage(PAGES.claudeKey));
  router.get('/connect-wingguy', servePage(PAGES.connect));
  router.get('/install-wingguy', servePage(PAGES.install));
  router.get('/your-links', servePage(PAGES.links));
  router.get('/introduction-example', servePage(PAGES.introExample));
  router.get('/follow-ups-example', servePage(PAGES.followupsExample));
  router.get('/inbox', servePage(PAGES.inboxExample));
  router.get('/thanks-for-connecting-example', servePage(PAGES.thanksExample));
  router.get('/guy', servePage(PAGES.guy));
  router.get('/privacy', servePage(PAGES.privacy));
  router.get('/terms', servePage(PAGES.terms));
  router.get('/how-campaigns-work', servePage(PAGES.howWorks));
  // Everything a client can do with Wingguy, on one page. GENERATED on each request from
  // content/wingguy-capabilities.json (utils/wingguyCapabilities.js) - the same list the chat answer
  // to "what can I do with Wingguy?" is built from, so the page can never fall behind a new feature.
  // Sent by link (the chat answer carries it), so noindex.
  router.get('/what-wingguy-can-do', (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    return res.end(fullPage(require('../utils/wingguyCapabilities').renderPage(), req.get('host'), {
      title: 'What you can do with Wingguy - I Know A Guy',
      description: 'Everything you can ask Wingguy for, on one page - tap a sentence to copy it.',
      noindex: true,
    }));
  });
  // The eight-stop client journey, one anchor per stop (#claude, #reconnect ...) so a welcome email can
  // link each stop. GENERATED on each request from content/client-journey.json - the same file the
  // portal's journey map draws from (utils/clientJourneyPage.js). Sent by link, so noindex.
  router.get('/your-first-weeks', (req, res) => {
    const journeyPage = require('../utils/clientJourneyPage');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    try {
      return res.end(fullPage(journeyPage.renderPage(), req.get('host'), { ...journeyPage.pageMeta(), noindex: true }));
    } catch (err) {
      logger.error(`[site] your-first-weeks failed: ${err && err.message}`);
      res.status(500);
      return res.end(fullPage('<div style="max-width:34rem;margin:4rem auto;padding:0 1.25rem;font-family:Georgia,serif;font-size:1.1rem;line-height:1.6;color:#2c2823"><p>That page didn\'t load. Ask your Claude "where are we up to?" instead.</p></div>', req.get('host'), { title: 'Your first weeks - I Know A Guy', description: '', noindex: true }));
    }
  });
  // Wingguy Learning guides: several Learning topics on one page, with pictures (Guy, 26 Nov 2026).
  // GENERATED on each request from docs/client-playbook.md - the same words wingguy_learn serves -
  // by utils/learnGuides.js, so there is one copy of the method. Sent by link, so noindex.
  // /learn itself is the front page: every guide and every topic in it, each one a link.
  router.get('/learn', (req, res) => {
    const guides = require('../utils/learnGuides');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    try {
      const meta = guides.indexMeta();
      return res.end(fullPage(guides.renderIndex(), req.get('host'), { title: meta.title, description: meta.description, noindex: true }));
    } catch (err) {
      logger.error(`[site] learn front page failed: ${err && err.message}`);
      res.status(500);
      return res.end(fullPage('<div style="max-width:34rem;margin:4rem auto;padding:0 1.25rem;font-family:Georgia,serif;font-size:1.1rem;line-height:1.6;color:#2c2823"><p>That page didn\'t load. Ask your Claude instead - it has the whole of Wingguy Learning.</p></div>', req.get('host'), { title: 'Wingguy Learning - I Know A Guy', description: '', noindex: true }));
    }
  });
  router.get('/learn/:slug', (req, res) => {
    const guides = require('../utils/learnGuides');
    let body = null; let meta = null;
    try { body = guides.renderGuide(req.params.slug); meta = guides.guideMeta(req.params.slug); } catch (err) {
      logger.error(`[site] learn guide ${req.params.slug} failed: ${err && err.message}`);
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    if (!body || !meta) {
      res.status(404);
      return res.end(fullPage('<div style="max-width:34rem;margin:4rem auto;padding:0 1.25rem;font-family:Georgia,serif;font-size:1.1rem;line-height:1.6;color:#2c2823"><p>That page isn\'t here. Ask your Claude instead - it has the whole of Wingguy Learning.</p><p><a href="/what-wingguy-can-do" style="color:#9a6a2f">What you can do with Wingguy</a></p></div>', req.get('host'), { title: 'Not found - I Know A Guy', description: '', noindex: true }));
    }
    return res.end(fullPage(body, req.get('host'), { title: meta.title, description: meta.description, noindex: true }));
  });
  router.get('/pick-your-people', servePage(PAGES.pickPeople));

  // ---------------------------------------------------------------------------
  // Top up your campaign (5 Nov 2026). The Monday numbers email carries a per-client link
  // (utils/topUpLink.js - client id + HMAC); the page shows a box for the search link; the POST
  // hands it to services/lhTopUp.js, which checks it and queues it for the client's machine.
  // No sign-in: the signed link is the trust, same level as the machine link in the same email.
  // The page body is a template with {{placeholders}} because it knows who it is for.
  // ---------------------------------------------------------------------------
  const escHtml = (s) => String(s === undefined || s === null ? '' : s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const parseTopUpForm = express.urlencoded({ extended: false, limit: '16kb' });

  async function renderTopUp(req, res, { message = '', kind = '', done = false } = {}) {
    const { verifyTopUpQuery } = require('../utils/topUpLink');
    const clientId = verifyTopUpQuery(req.method === 'POST' ? req.body : req.query);
    const tpl = loadBody(PAGES.topUp);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    if (!clientId) {
      const body = tpl
        .replace('{{DEK}}', 'This page only works from the link in your own Monday email.')
        .replace('{{MESSAGE}}', '<div class="msg bad">That link is not one of ours, or it has been cut short. Open the Monday campaign-numbers email and click <b>paste it here</b> - or open a chat with your Claude and say <b>top up my campaign with this search</b>.</div>')
        .replace('{{FORM}}', '');
      return res.status(403).end(fullPage(body, req.get('host'), PAGES.topUp));
    }
    let client = null;
    try { client = await require('../services/clientService').getClientById(clientId); } catch (_e) { client = null; }
    const first = client ? (client.clientFirstName || String(client.clientName || '').split(/\s+/)[0]) : '';
    const c = encodeURIComponent(clientId);
    const k = encodeURIComponent(String((req.method === 'POST' ? req.body : req.query).k || ''));
    // One campaign is the method, so the box alone is the normal page. A client running several
    // (Guy himself, Sam) gets a dropdown rather than a refusal.
    let campaignField = '';
    if (!done) {
      try {
        const pick = await require('../services/lhTopUp').pickCampaign(clientId);
        if (pick.choose && pick.choose.length > 1) {
          const chosen = String((req.body || {}).campaign || '');
          campaignField = `
          <label for="campaign">Which campaign</label>
          <select id="campaign" name="campaign" style="font:16px Georgia,serif;padding:8px;margin-bottom:14px;max-width:100%">
            ${pick.choose.map((x) => `<option value="${escHtml(x.id)}"${String(x.id) === chosen ? ' selected' : ''}>${escHtml(x.name || `Campaign ${x.id}`)}${x.paused ? ' (paused)' : ''}</option>`).join('')}
          </select>`;
        }
      } catch (_e) { /* the POST will say what is wrong */ }
    }
    const form = done ? '' : `
        <form method="post" action="/site/top-up">
          <input type="hidden" name="c" value="${escHtml(clientId)}">
          <input type="hidden" name="k" value="${escHtml(String((req.method === 'POST' ? req.body : req.query).k || ''))}">${campaignField}
          <label for="url">Your search link - copied whole from the address bar (LinkedIn people search, Sales Navigator search, or a Sales Navigator lead list)</label>
          <textarea id="url" name="url" placeholder="https://www.linkedin.com/sales/search/people?..." required>${escHtml(req.method === 'POST' && kind === 'bad' ? (req.body || {}).url : '')}</textarea>
          <button type="submit">Add these people to my campaign</button>
        </form>`;
    const dek = first ? `Hi ${escHtml(first)}. Paste your search link and Wingguy puts those people into your campaign.` : 'Paste your search link and Wingguy puts those people into your campaign.';
    const body = tpl
      .replace('{{DEK}}', dek)
      .replace('{{MESSAGE}}', message ? `<div class="msg ${kind}">${message}</div>` : '')
      .replace('{{FORM}}', form + (done ? `<p><a href="/top-up?c=${c}&k=${k}">Send another search</a></p>` : ''));
    return res.end(fullPage(body, req.get('host'), PAGES.topUp));
  }

  router.get('/top-up', (req, res) => renderTopUp(req, res).catch((err) => {
    logger.error(`[site] top-up page failed: ${err && err.message}`);
    res.status(500).send('The page is briefly unavailable - please try again, or reply to your Monday email.');
  }));

  router.post('/site/top-up', parseTopUpForm, async (req, res) => {
    try {
      const { verifyTopUpQuery } = require('../utils/topUpLink');
      const clientId = verifyTopUpQuery(req.body || {});
      if (!clientId) return renderTopUp(req, res);
      const client = await require('../services/clientService').getClientById(clientId);
      if (!client) return renderTopUp(req, res, { message: 'That client record could not be found - reply to your Monday email and I will sort it.', kind: 'bad' });
      const r = await require('../services/lhTopUp').requestTopUp({ client, url: (req.body || {}).url, campaign: (req.body || {}).campaign, requestedBy: 'top-up page' });
      logger.info(`[site] top-up ${r.ok ? 'queued' : 'refused'} for ${clientId}`);
      if (!r.ok) return renderTopUp(req, res, { message: escHtml(r.text).replace(/\n/g, '<br>'), kind: 'bad' });
      return renderTopUp(req, res, { message: `<b>Queued.</b> ${escHtml(r.text.split('\n\n')[0].replace(/^Queued\.\s*/, ''))}`, kind: 'good', done: true });
    } catch (err) {
      logger.error(`[site] top-up submit failed: ${err && err.message}`);
      return res.status(500).send('Something went wrong queueing the top-up - please try again, or reply to your Monday email.');
    }
  });

  const { BUILDER_LOOKUP, BUILDER_PLAN, isBuilderSubscription } = require('../services/builderPlan');
  const MONTHLY_LOOKUP = 'ikag_membership_150_monthly';
  const SETUP_LOOKUP = 'ikag_setup_fee_100';
  const parseForm2 = express.urlencoded({ extended: false, limit: '8kb' });
  let cachedPriceIds = null;

  async function ensureJoinPrices(stripe) {
    if (cachedPriceIds) return cachedPriceIds;
    const found = await stripe.prices.list({ lookup_keys: [MONTHLY_LOOKUP, SETUP_LOOKUP], limit: 10 });
    let monthly = found.data.find((p) => p.lookup_key === MONTHLY_LOOKUP);
    let setup = found.data.find((p) => p.lookup_key === SETUP_LOOKUP);
    if (!monthly) {
      const product = await stripe.products.create({
        name: 'I Know A Guy membership',
        description: 'Network Accelerator membership - weekly sessions plus the machinery.',
      });
      monthly = await stripe.prices.create({
        product: product.id, currency: 'aud', unit_amount: 15000,
        recurring: { interval: 'month' }, lookup_key: MONTHLY_LOOKUP,
        nickname: 'Membership $150/month',
      });
    }
    // Its own product, so Checkout's breakdown reads "Set-up fee" + the
    // membership rather than the membership listed twice.
    if (!setup) {
      const feeProduct = await stripe.products.create({
        name: 'Set-up fee',
        description: 'One-off set-up - with your first month, this makes up the $250 to get started.',
      });
      setup = await stripe.prices.create({
        product: feeProduct.id, currency: 'aud', unit_amount: 10000,
        lookup_key: SETUP_LOOKUP, nickname: 'Set-up fee $100',
      });
    }
    cachedPriceIds = { monthly: monthly.id, setup: setup.id };
    return cachedPriceIds;
  }

  // The network builder price ($30/month, services/builderPlan.js), found by lookup key and
  // created on first use like the two above. Its own product, so Stripe's page and receipts say
  // what it is rather than "membership" at a price nobody else pays.
  let cachedBuilderPriceId = null;
  async function ensureBuilderPrice(stripe) {
    if (cachedBuilderPriceId) return cachedBuilderPriceId;
    const found = await stripe.prices.list({ lookup_keys: [BUILDER_LOOKUP], limit: 1 });
    let price = found.data[0];
    if (!price) {
      const product = await stripe.products.create({
        name: 'I Know A Guy network builder membership',
        description: 'Everything in the membership, at the network builder rate.',
      });
      price = await stripe.prices.create({
        product: product.id, currency: 'aud', unit_amount: 3000,
        recurring: { interval: 'month' }, lookup_key: BUILDER_LOOKUP,
        nickname: 'Network builder $30/month',
      });
    }
    cachedBuilderPriceId = price.id;
    return cachedBuilderPriceId;
  }

  router.post('/site/join/checkout', parseForm2, async (req, res) => {
    try {
      const { stripe, isStripeAvailable } = require('../config/stripeClient');
      if (!isStripeAvailable()) {
        return res.status(503).send('Payments are briefly unavailable - please try again shortly, or reply to any email from Guy.');
      }
      const prices = await ensureJoinPrices(stripe);
      const ref = String((req.body && req.body.ref) || '').slice(0, 80).trim();
      const origin = `${req.protocol}://${req.get('host')}`;
      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        // "$250 to get started" = the first month ($150, the subscription's
        // normal first charge, today) + a $100 set-up fee. The next $150
        // lands a month from now. A plain subscription: Stripe's two delay
        // levers both misfire here (trial_period_days dresses the page in
        // free-trial wording; billing_cycle_anchor + proration 'none' is
        // rejected alongside a one-time price), and this needs neither.
        line_items: [
          { price: prices.monthly, quantity: 1 },
          { price: prices.setup, quantity: 1 },
        ],
        success_url: `${origin}/join/thanks`,
        cancel_url: `${origin}/join`,
        metadata: { source: 'knowaguy-join', referrer: ref || '' },
        subscription_data: { metadata: { source: 'knowaguy-join', referrer: ref || '' } },
        // The joiner's own name, asked on the Stripe page itself - the
        // cardholder name is whoever's card it is, so it can't be trusted as
        // identity. These land on the session and the webhook builds the
        // master Clients row from them (checkout.session.completed).
        custom_fields: [
          { key: 'first_name', label: { type: 'custom', custom: 'First name' }, type: 'text' },
          { key: 'last_name', label: { type: 'custom', custom: 'Last name' }, type: 'text' },
        ],
      });
      logger.info(`[site] join checkout session created${ref ? ` (ref=${ref})` : ''}`);
      return res.redirect(303, session.url);
    } catch (err) {
      logger.error(`[site] join checkout failed: ${err && err.message}`);
      return res.status(500).send('Something went wrong starting the payment - please try again, or reply to any email from Guy.');
    }
  });

  // The network builder checkout - the /join/builder button. Same source as a normal join, so the
  // webhook runs the full provisioning chain; plan=builder on the session and the subscription is
  // what the referral sweep and the restart link read. One line item: $30 now, $30 monthly.
  router.post('/site/join/builder/checkout', parseForm2, async (req, res) => {
    try {
      const { stripe, isStripeAvailable } = require('../config/stripeClient');
      if (!isStripeAvailable()) {
        return res.status(503).send('Payments are briefly unavailable - please try again shortly, or reply to any email from Guy.');
      }
      const price = await ensureBuilderPrice(stripe);
      const ref = String((req.body && req.body.ref) || '').slice(0, 80).trim();
      const origin = `${req.protocol}://${req.get('host')}`;
      const meta = { source: 'knowaguy-join', plan: BUILDER_PLAN, referrer: ref || '' };
      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        line_items: [{ price, quantity: 1 }],
        success_url: `${origin}/join/thanks`,
        cancel_url: `${origin}/join/builder`,
        metadata: meta,
        subscription_data: { metadata: meta },
        custom_fields: [
          { key: 'first_name', label: { type: 'custom', custom: 'First name' }, type: 'text' },
          { key: 'last_name', label: { type: 'custom', custom: 'Last name' }, type: 'text' },
        ],
      });
      logger.info(`[site] builder join checkout session created${ref ? ` (ref=${ref})` : ''}`);
      return res.redirect(303, session.url);
    } catch (err) {
      logger.error(`[site] builder join checkout failed: ${err && err.message}`);
      return res.status(500).send('Something went wrong starting the payment - please try again, or reply to any email from Guy.');
    }
  });

  // Restarting after a lapse. The link lives in the "your account has paused"
  // draft (services/billingLapseService) and is signed per client, so it can
  // sit in an inbox for months. It opens a fresh Checkout for the $150 monthly
  // only - no set-up fee - on their EXISTING Stripe customer, so the webhook
  // finds their row by customer id and switches them back to Active.
  router.get('/rejoin/thanks', servePage(PAGES.rejoinThanks));
  router.get('/rejoin', async (req, res) => {
    const clientId = String(req.query.c || '').slice(0, 80);
    const unknown = 'This restart link is not valid any more - just reply to any email from Guy and he will send a fresh one.';
    try {
      const lapse = require('../services/billingLapseService');
      if (!lapse.verifyRejoinToken(clientId, req.query.t)) return res.status(404).send(unknown);
      const client = await require('../services/clientService').getClientById(clientId);
      if (!client || !client.stripeCustomerId) return res.status(404).send(unknown);
      if (client.status === 'Active') return res.redirect(303, '/rejoin/thanks');
      const { stripe, isStripeAvailable } = require('../config/stripeClient');
      if (!isStripeAvailable()) {
        return res.status(503).send('Payments are briefly unavailable - please try again shortly, or reply to any email from Guy.');
      }
      // A network builder restarts at $30, not $150 - judged from the subscription that lapsed.
      let wasBuilder = false;
      if (client.stripeSubscriptionId) {
        const old = await stripe.subscriptions.retrieve(client.stripeSubscriptionId).catch(() => null);
        wasBuilder = isBuilderSubscription(old);
      }
      const price = wasBuilder ? await ensureBuilderPrice(stripe) : (await ensureJoinPrices(stripe)).monthly;
      const origin = `${req.protocol}://${req.get('host')}`;
      const meta = wasBuilder
        ? { source: 'knowaguy-rejoin', clientId, plan: BUILDER_PLAN }
        : { source: 'knowaguy-rejoin', clientId };
      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        customer: client.stripeCustomerId,
        line_items: [{ price, quantity: 1 }],
        success_url: `${origin}/rejoin/thanks`,
        cancel_url: `${origin}/`,
        metadata: meta,
        subscription_data: { metadata: meta },
      });
      logger.info(`[site] rejoin checkout session created for ${clientId}`);
      return res.redirect(303, session.url);
    } catch (err) {
      logger.error(`[site] rejoin checkout failed for ${clientId}: ${err && err.message}`);
      return res.status(500).send('Something went wrong starting the payment - please try again, or reply to any email from Guy.');
    }
  });

  // Public images for the site. Scoped to content/site/assets rather than
  // content/site, so homepage.html can never be served as a raw file.
  router.use('/assets', express.static(path.join(__dirname, '..', 'content', 'site', 'assets'), {
    maxAge: '7d',
    index: false,
    dotfiles: 'ignore',
  }));

  // Both public forms post here. Accepts JSON (the page's fetch) or a plain
  // form POST, so the form still works if JavaScript never runs.
  const parseJson = express.json({ limit: '32kb' });
  const parseForm = express.urlencoded({ extended: false, limit: '32kb' });

  router.post('/site/enquiry', parseJson, parseForm, async (req, res) => {
    const body = req.body || {};
    const kind = body.kind === 'subscribe' ? 'subscribe' : 'enquiry';

    const result = await enquiries.record({
      kind,
      name: body.name,
      email: body.email,
      referrer: body.referrer,
      note: body.note,
      sourcePage: body.sourcePage || req.get('referer') || null,
      userAgent: req.get('user-agent') || null,
    });

    if (!result.ok) {
      logger.warn(`[site] ${kind} rejected: ${result.error}`);
      return res.status(400).json({ ok: false, error: result.error });
    }

    logger.info(`[site] ${kind} received${result.duplicate ? ' (already subscribed)' : ` (row ${result.id})`}`);
    if (!result.duplicate) {
      notifyGuy({
        id: result.id, kind, name: body.name, email: body.email,
        referrer: body.referrer, note: body.note,
        alsoSubscribe: kind === 'enquiry' && isTruthy(body.alsoSubscribe),
      });
    }

    // They ticked "send me the series too". Recorded as its own subscription
    // row so the drip has one consistent place to read from, and so an
    // unsubscribe later doesn't have to reason about which door they came in.
    // Deliberately after the response is prepared: a failure here must never
    // cost us the enquiry itself.
    if (kind === 'enquiry' && isTruthy(body.alsoSubscribe)) {
      const sub = await enquiries.record({
        kind: 'subscribe',
        name: body.name,
        email: body.email,
        referrer: body.referrer,
        sourcePage: 'enquiry-form opt-in',
        userAgent: req.get('user-agent') || null,
      });
      if (!sub.ok) logger.warn(`[site] opt-in subscribe failed for enquiry ${result.id}: ${sub.error}`);
    }

    return res.json({ ok: true });
  });

  // ---- Unsubscribe -------------------------------------------------------
  // GET is the link in the footer; POST is what Gmail's own Unsubscribe button
  // calls (List-Unsubscribe-Post: One-Click). Both must work, and neither may
  // ask the person to log in or confirm — a one-click header that then demands
  // a form is worse than not offering one.
  const unsubPage = (title, body) => `<!doctype html>
<html lang="en-AU"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${title}</title>
<style>
  body{margin:0;background:#F2EEE6;color:#22201C;font-family:system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;line-height:1.65;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:2rem}
  .card{max-width:30rem}
  h1{font-family:"Iowan Old Style","Palatino Linotype",Palatino,Georgia,serif;font-weight:600;font-size:1.8rem;margin:0 0 .8rem}
  p{color:#4C473F;margin:0 0 1rem}
  a{color:#1E5E58}
  @media (prefers-color-scheme:dark){body{background:#1A1917;color:#ECE6DA}p{color:#B6AD9E}a{color:#63B6AB}}
</style></head><body><div class="card">${body}</div></body></html>`;

  async function handleUnsubscribe(req, res) {
    const token = req.query.t || req.query.token || (req.body && req.body.t) || '';
    // Prospects (site_enquiries rows) first; then clients, whose token lives on their row in the
    // master Clients table (services/clientUnsubscribe.js). One link format for both.
    // Then Guy's weekly list, "Network building, rethought" (services/listEditions.js), whose
    // token is per send.
    let result = await enquiries.unsubscribeByToken(token);
    let isClient = false;
    let isList = false;
    if (!result.ok) {
      result = await require('../services/clientUnsubscribe').unsubscribeClientByToken(token);
      isClient = result.ok;
    }
    if (!result.ok) {
      result = await require('../services/listEditions').unsubscribeByToken(token);
      isList = result.ok;
    }

    if (req.method === 'POST') {
      // One-click clients want a bare 200, not a page.
      logger.info(`[site] one-click unsubscribe ${result.ok ? 'ok' : 'failed'}`);
      return res.status(result.ok ? 200 : 400).end();
    }

    if (!result.ok) {
      return res.status(404).send(unsubPage('Link not recognised', `
        <h1>That link didn't work</h1>
        <p>It may have already been used, or been cut short by an email client.</p>
        <p>Reply to any of my emails with the word STOP and I'll take you off the list myself.</p>`));
    }

    if (isClient) {
      logger.info('[site] client unsubscribed from the weekly emails via link');
      return res.send(unsubPage('Unsubscribed', `
        <h1>Done - no more weekly emails.</h1>
        <p>You won't get the weekly emails from me any more. Everything else - your portal, Wingguy, our sessions - carries on exactly as before.</p>
        <p>Changed your mind later? Just tell me and I'll switch them back on.</p>
        <p>- Guy</p>`));
    }

    if (isList) {
      logger.info(`[site] weekly list unsubscribe via link${result.test ? ' (test copy - nothing changed)' : ''}`);
      return res.send(unsubPage('Unsubscribed', `
        <h1>Done - you're off the list.</h1>
        <p>You won't get Network building, rethought any more. No hard feelings at all, and thanks for reading.</p>
        <p>- (I know a) Guy</p>${result.test ? '\n        <p><em>This was a test copy, so nobody was taken off.</em></p>' : ''}`));
    }

    logger.info('[site] unsubscribed via link');
    return res.send(unsubPage('Unsubscribed', `
      <h1>Done - you're off the list.</h1>
      <p>You won't get any more of the series. No hard feelings, and thanks for giving it a go.</p>
      <p>Everything's still there to read whenever you like, at <a href="/series">the library</a>.</p>
      <p>- (I know a) Guy</p>`));
  }

  router.get('/series/unsubscribe', handleUnsubscribe);
  router.post('/series/unsubscribe', express.urlencoded({ extended: false }), handleUnsubscribe);

  // ---- Run the drip ------------------------------------------------------
  // Protected by the same shared secret the other jobs use. ?dryRun=1 builds
  // everything and reports what WOULD go out, touching nobody's inbox.
  router.post('/api/series/run-drip', parseJson, parseForm, async (req, res) => {
    const supplied = req.get('x-drip-secret') || (req.body && req.body.secret) || req.query.secret || '';
    const expected = (process.env.PB_WEBHOOK_SECRET || '').trim();
    if (!expected || supplied !== expected) {
      logger.warn('[drip] run rejected: bad or missing secret');
      return res.status(401).json({ ok: false, error: 'unauthorised' });
    }
    const dryRun = String(req.query.dryRun || (req.body && req.body.dryRun) || '') === '1';
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || (req.body && req.body.limit) || '25', 10) || 25));
    try {
      const drip = require('../services/seriesDrip');
      const out = await drip.runDrip({ dryRun, limit });
      return res.json(out);
    } catch (err) {
      logger.error(`[drip] run threw: ${err && err.message}`);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.use(router);
  logger.info('[site] marketing routes mounted at /home (+ POST /site/enquiry, /series/unsubscribe, /api/series/run-drip)');
};
