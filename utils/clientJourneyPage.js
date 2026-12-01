// knowaguy.com.au/your-first-weeks - the eight-stop client journey as a public page (1 Dec 2026).
//
// GENERATED on each request from content/client-journey.json, the same file the portal's journey map
// draws from (services/clientJourney.js), so the page and the portal can never say different things.
// Each stop has its own anchor (#claude, #reconnect, #voice ...) - the KEY from the JSON, which never
// changes once clients have seen it - so an email can link one stop at a time.
//
// Why it exists: the portal shows the journey only inside a client's own login, folded away, opened
// by clicking a stop. A welcome email had nothing to link to. Guy, 1 Dec 2026 (Courtney Ives'
// welcome): "links to the whole roadmap - what connecting Wingguy to Claude means, what Reconnect
// means, and what we'll be doing."
//
// Shell: the same editorial one-pager look as /connect-wingguy and /your-claude-key.

const fs = require('fs');
const path = require('path');

const JOURNEY_FILE = path.join(__dirname, '..', 'content', 'client-journey.json');

// Where a stop has a public step-by-step page of its own, the stop points to it. Only pages a
// client can open without logging in - portal links would need their token.
const HOW_TO = {
  claude: { href: '/connect-wingguy', label: 'Have a go at it on your own', sub: 'Connecting Wingguy to Claude, step by step - about five minutes' },
  voice: { href: '/your-claude-key', label: 'Have a go at it on your own', sub: 'Setting up your Claude key, step by step - about fifteen minutes' },
  calendar: { href: '/inbox', label: 'See how "go through my inbox" works', sub: 'The two-minute setup, and a made-up run' },
  linkedin: { href: '/install-wingguy', label: "See exactly how we'll install it", sub: 'Every screen pictured, Windows or Mac - about two minutes' },
};

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function loadJourney() {
  return JSON.parse(fs.readFileSync(JOURNEY_FILE, 'utf8'));
}

const STYLE = `<style>
  :root {
    color-scheme: light;
    --ground: #e9e2d3; --card: #fbf9f3; --ink: #2c2823; --ink-deep: #221f1a; --ink-soft: #6f6558;
    --ink-mid: #4a423a; --rule: #e2dccd; --dark: #211d18; --gold: #c49a5e; --gold-ink: #9a6a2f; --cream: #f3ede1;
  }
  html { scroll-behavior: smooth; }
  body { margin: 0; background: var(--ground); color: var(--ink);
    font-family: Georgia, "Iowan Old Style", "Palatino Linotype", "Times New Roman", serif; -webkit-font-smoothing: antialiased; }
  .op-page { padding: 28px 16px 52px; }
  .op { max-width: 640px; margin: 0 auto 22px; background: var(--card); border-radius: 6px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,.10); }
  .op-mast { background: var(--dark); padding: 34px 40px 30px; }
  .op-eb { font-size: 11px; letter-spacing: .22em; text-transform: uppercase; color: var(--gold); margin: 0 0 12px; }
  .op-wm { font-size: 30px; margin: 0; font-weight: 400; }
  .op-wm a { color: var(--cream); text-decoration: none; }
  .op-c { padding: 34px 40px 8px; }
  .op-t { font-size: 28px; line-height: 1.25; margin: 0 0 12px; color: var(--ink-deep); font-weight: 400; text-wrap: balance; }
  .op-dek { font-style: italic; color: var(--ink-soft); font-size: 18px; line-height: 1.5; margin: 0 0 20px; text-wrap: balance; }
  .op-r { border: 0; border-top: 1px solid var(--rule); margin: 0 0 22px; }
  .op-body p { font-size: 17px; line-height: 1.66; margin: 0 0 1.15rem; }
  .op-body a { color: var(--gold-ink); }
  .op-body a:focus-visible { outline: 2px solid var(--gold-ink); outline-offset: 2px; }
  .map { list-style: none; margin: 0 0 1.6rem; padding: 0; counter-reset: stop; border-top: 1px solid var(--rule); }
  .map li { counter-increment: stop; border-bottom: 1px solid var(--rule); }
  .map a { display: flex; gap: 12px; align-items: baseline; padding: 10px 2px; text-decoration: none; color: var(--ink); }
  .map a::before { content: counter(stop); min-width: 1.4em; color: var(--gold-ink); font-size: 15px; }
  .map a:hover .map-name { text-decoration: underline; }
  .map-name { font-size: 17px; }
  .map-when { margin-left: auto; font-size: 13px; font-style: italic; color: var(--ink-soft); white-space: nowrap; padding-left: 10px; }
  .stop { scroll-margin-top: 16px; padding-top: 1.4rem; margin-top: 1rem; border-top: 1px solid var(--rule); }
  .stop-eb { font-size: 11px; letter-spacing: .18em; text-transform: uppercase; color: var(--gold-ink); margin: 0 0 6px; }
  .stop h2 { font-size: 24px; line-height: 1.25; margin: 0 0 4px; color: var(--ink-deep); font-weight: 400; }
  .op-body .stop-line { font-style: italic; color: var(--ink-soft); font-size: 17px; margin: 0 0 .9rem; }
  .parts { margin: 0 0 1rem; padding: 4px 0 0; }
  .part { margin: 0 0 .8rem; padding-left: 14px; border-left: 3px solid var(--rule); }
  .part-h { font-size: 12px; letter-spacing: .12em; text-transform: uppercase; color: var(--ink-soft); margin: 0 0 2px; }
  .op-body .part p { font-size: 16px; line-height: 1.6; margin: 0; }
  .why { margin: 1.2rem 0 1.4rem; padding: 14px 18px 4px; border: 1px solid var(--rule); border-left: 3px solid var(--gold); border-radius: 3px; background: var(--cream); }
  .op-body .why p { font-size: 16px; line-height: 1.6; margin: 0 0 .7rem; color: var(--ink-mid); }
  .why-h { font-size: 17px; color: var(--ink-deep); }
  .shot { display: block; max-width: 100%; height: auto; margin: .2rem 0 1rem; border: 1px solid #d6cfc2; border-radius: 6px; background: #fff; }
  .boxes { margin: 0 0 1.1rem; padding-left: 1.2rem; }
  .sec { margin: 1.2rem 0 1.4rem; }
  .sec h3 { font-size: 19px; line-height: 1.3; margin: 0 0 .5rem; color: var(--ink-deep); font-weight: 400; }
  .op-body .sec p { font-size: 16px; line-height: 1.6; }
  .cmp-wrap { overflow-x: auto; margin: .3rem 0 1rem; }
  .cmp { width: 100%; border-collapse: collapse; font-size: 14.5px; line-height: 1.45; background: #fff; }
  .cmp th, .cmp td { border: 1px solid var(--rule); padding: 8px 10px; text-align: left; vertical-align: top; }
  .cmp tr:first-child th { background: var(--cream); font-weight: 700; color: var(--ink-deep); }
  .cmp th[scope="row"] { font-weight: 700; color: var(--ink-mid); width: 22%; }
  .hsteps, .hitems { margin: .2rem 0 .6rem; padding-left: 1.3rem; }
  .hsteps li, .hitems li { font-size: 16px; line-height: 1.6; margin: 0 0 .5rem; }
  .shot-step { max-width: min(340px, 100%); margin: .5rem 0 .3rem; }
  .hpoints { margin: .45rem 0 .2rem; padding-left: 1.2rem; }
  .hpoints li { margin: 0 0 .35rem; }
  .part { min-width: 0; }
  .boxes li { font-size: 16px; line-height: 1.55; margin: 0 0 .45rem; }
  .op-body .why-line { padding: 12px 16px; background: var(--cream); border-left: 3px solid var(--gold); border-radius: 0; font-size: 16px; line-height: 1.6; }
  .says { list-style: none; margin: 0 0 1.2rem; padding: 0; }
  .says li { font-size: 16px; line-height: 1.55; margin: 0 0 .55rem; padding-left: 14px; border-left: 3px solid var(--gold); }
  .says-h { font-size: 12px; letter-spacing: .12em; text-transform: uppercase; color: var(--ink-soft); margin: 0 0 .5rem; }
  .op-body .howto { margin: .4rem 0 1rem; }
  .op-body .howto a { display: block; padding: 14px 18px; background: var(--dark); color: var(--cream); border-left: 5px solid var(--gold); border-radius: 4px; text-decoration: none; }
  .op-body .howto a:hover { background: #2f2a23; }
  .howto-l { display: block; font-size: 20px; line-height: 1.3; }
  .howto-s { display: block; font-size: 14px; color: var(--gold); margin-top: 3px; font-style: italic; }
  .op-body .top { font-size: 13px; margin: 0; }
  .op-body .top a { color: var(--ink-soft); }
  .op-foot { padding: 18px 40px 6px; border-top: 1px solid var(--rule); margin-top: 1.6rem; font-size: 14px; line-height: 1.6; color: var(--ink-soft); }
  .op-foot a { color: var(--gold-ink); }
  .op-sign { margin: .9rem 0 0; }
  .op-bar { background: var(--dark); height: 34px; }
  @media (max-width: 520px) {
    .op-mast, .op-c, .op-foot { padding-left: 22px; padding-right: 22px; }
    .op-t { font-size: 24px; } .op-wm { font-size: 26px; }
    .map-when { display: none; }
  }
</style>`;

function renderWhy(why) {
  if (!why) return '';
  const reasons = (why.reasons || [])
    .map((r) => `<p><b>${esc(r.title)}.</b> ${esc(r.text)}</p>`).join('\n');
  return `<div class="why" id="why-reconnect-first">
  <p class="why-h"><b>${esc(why.heading)}</b> - ${esc(why.line)}</p>
${reasons}
</div>`;
}

// "Things you'll find yourself saying" - only stops that carry examples (stop 1 since 1 Dec 2026).
// Every sentence must already be in content/client-phrases.json (tests/client-journey-page.test.js).
function renderExamples(stop) {
  if (!Array.isArray(stop.examples) || !stop.examples.length) return '';
  const items = stop.examples.map((e) => `<li><b>"${esc(e.say)}"</b> - ${esc(e.what)}</li>`).join('\n');
  return `  <p class="says-h">${esc(stop.examplesHeading || "Things you'll find yourself saying")}</p>
  <ul class="says">
${items}
  </ul>`;
}

// A picture of the screen the stop is about (Reconnect's Today screen, 1 Dec 2026) - always a
// screen with every box folded or made-up names: a real person's name never goes on a public page.
function renderPicture(stop) {
  if (!stop.picture || !stop.picture.src) return '';
  return `  <img class="shot" src="${esc(stop.picture.src)}" alt="${esc(stop.picture.alt || '')}">`;
}

// The boxes on that screen, one line each - names word for word as the portal shows them.
function renderBoxes(stop) {
  if (!Array.isArray(stop.boxes) || !stop.boxes.length) return '';
  const items = stop.boxes.map((b) => `<li><b>${esc(b.name)}</b> - ${esc(b.what)}</li>`).join('\n');
  return `  <ul class="boxes">
${items}
  </ul>`;
}

// The long form of "What happens" for the public page (Reconnect's LinkedIn link, 1 Dec 2026): a
// lead line, numbered steps (a step may carry a picture), then what follows. The portal keeps the
// one-sentence "happens" - it shows text only.
function renderSteps(h) {
  const steps = (h.steps || []).map((s) => `<li>${s.name ? `<b>${esc(s.name)}</b> ` : ''}${esc(s.text)}${Array.isArray(s.points) && s.points.length ? `<ul class="hpoints">${s.points.map((p) => `<li><b>${esc(p.name)}</b> ${esc(p.what)}</li>`).join('')}</ul>` : ''}${s.picture ? `<img class="shot shot-step" src="${esc(s.picture.src)}" alt="${esc(s.picture.alt || '')}">` : ''}</li>`).join('\n');
  const items = (h.items || []).map((i) => `<li><b>${esc(i.name)}</b> - ${esc(i.what)}</li>`).join('\n');
  return `${h.lead ? `<p>${esc(h.lead)}</p>` : ''}
<ol class="hsteps">
${steps}
</ol>
${h.then ? `<p>${esc(h.then)}</p>` : ''}
${items ? `<ul class="hitems">\n${items}\n</ul>` : ''}`;
}

// A stop told in its own sections (stop 3, the Claude key and the voice page, 1 Dec 2026): each has a
// heading, paragraphs, an optional side-by-side comparison, an optional picture and a button. Since
// stop 8 (the Linked Helper machine, 1 Dec 2026) a section may also carry a lead line, numbered steps
// (a step may have a bold name, sub-points and a picture), a short list, things to say to Claude, a
// closing line, and more than one button. The
// sections replace "What happens" and "Your part" on the page; the portal keeps those sentences.
function renderSections(stop) {
  if (!Array.isArray(stop.sections) || !stop.sections.length) return '';
  return stop.sections.map((s) => {
    const paras = (s.paragraphs || []).map((p) => `<p>${esc(p)}</p>`).join('\n');
    let table = '';
    if (s.compare) {
      const head = `<tr>${s.compare.cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr>`;
      const rows = s.compare.rows.map((r) => `<tr><th scope="row">${esc(r[0])}</th>${r.slice(1).map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('\n');
      table = `<div class="cmp-wrap"><table class="cmp">\n${head}\n${rows}\n</table></div>`;
    }
    const pic = s.picture ? `<img class="shot" src="${esc(s.picture.src)}" alt="${esc(s.picture.alt || '')}">` : '';
    const lead = s.lead ? `<p>${esc(s.lead)}</p>` : '';
    const steps = Array.isArray(s.steps) && s.steps.length ? renderSteps({ steps: s.steps }) : '';
    const items = Array.isArray(s.items) && s.items.length ? `<ul class="hitems">\n${s.items.map((i) => `<li><b>${esc(i.name)}</b> - ${esc(i.what)}</li>`).join('\n')}\n</ul>` : '';
    const says = Array.isArray(s.says) && s.says.length ? `<ul class="says">\n${s.says.map((e) => `<li><b>"${esc(e.say)}"</b> - ${esc(e.what)}</li>`).join('\n')}\n</ul>` : '';
    const then = s.then ? `<p>${esc(s.then)}</p>` : '';
    const links = (s.links || []).map((l) => `<p class="howto"><a href="${esc(l.href)}"><span class="howto-l">${esc(l.label)} &rarr;</span>${l.sub ? `<span class="howto-s">${esc(l.sub)}</span>` : ''}</a></p>`).join('\n');
    const after = s.after ? `<p class="why-line">${esc(s.after)}</p>` : '';
    const link = s.link ? `<p class="howto"><a href="${esc(s.link.href)}"${/^https?:/.test(s.link.href) ? ' target="_blank" rel="noopener"' : ''}><span class="howto-l">${esc(s.link.label)}</span>${s.link.sub ? `<span class="howto-s">${esc(s.link.sub)}</span>` : ''}</a></p>` : '';
    return `  <div class="sec">
  <h3>${esc(s.heading)}</h3>
${paras}
${table}
${pic}
${lead}
${steps}
${items}
${says}
${then}
${after}
${link}
${links}
  </div>`;
  }).join('\n');
}

// Things to type in the /wg window inside LinkedIn (stop 4, 1 Dec 2026). Not Claude phrases, so they
// are not in content/client-phrases.json - the words come from the /wg Learning topic.
function renderPanel(stop) {
  if (!stop.panel || !Array.isArray(stop.panel.items) || !stop.panel.items.length) return '';
  const items = stop.panel.items.map((e) => `<li><b>"${esc(e.say)}"</b> - ${esc(e.what)}</li>`).join('\n');
  return `  <p class="says-h">${esc(stop.panel.heading || 'In the Wingguy window')}</p>
  <ul class="says">
${items}
  </ul>`;
}

// How /wg reads where a conversation is up to (stop 4, 1 Dec 2026): made-up situations, each a
// behaviour already built (ask before times, both clocks, booking-link reader, re-offer, confirm-first).
function renderSituations(stop) {
  const s = stop.situations;
  if (!s || !Array.isArray(s.items) || !s.items.length) return '';
  const items = s.items.map((i) => `<li><b>${esc(i.when)}</b> - ${esc(i.does)}</li>`).join('\n');
  return `  <p class="says-h">${esc(s.heading)}</p>
  <ul class="says">
${items}
  </ul>
${s.after ? `  <p class="note">${esc(s.after)}</p>` : ''}`;
}

function renderStop(stop, n, why) {
  const how = stop.sections ? null : HOW_TO[stop.key];
  const parts = [
    ['What happens', stop.sections ? null : stop.happens, stop.happensSteps],
    ['Your part', stop.sections ? null : stop.yourPart],
    ['What you walk away with', stop.walkAway],
  ].filter(([, t]) => t)
    .map(([h, t, steps]) => `<div class="part"><p class="part-h">${esc(h)}</p>${steps ? renderSteps(steps) : `<p>${esc(t)}</p>`}</div>`).join('\n');
  return `<section class="stop" id="${esc(stop.key)}">
  <p class="stop-eb">Stop ${n} · ${esc(stop.when)}</p>
  <h2>${esc(stop.name)}</h2>
  <p class="stop-line">${esc(stop.line)}</p>
  <p>${esc(stop.intro)}</p>
${renderPicture(stop)}
${renderBoxes(stop)}
${stop.picture2 ? renderPicture({ picture: stop.picture2 }) : ''}
${stop.why ? `  <p class="why-line" id="why-${esc(stop.key)}-first"><b>Why ${esc(stop.name)} comes first:</b> ${esc(stop.why)}</p>` : ''}
${(stop.more || []).map((p) => `  <p>${esc(p)}</p>`).join('\n')}
${renderSituations(stop)}
${renderPanel(stop)}
${renderExamples(stop)}
${(stop.moreAfter || []).map((p) => `  <p>${esc(p)}</p>`).join('\n')}
${renderSections(stop)}
  <div class="parts">
${parts}
  </div>
${stop.key === 'reconnect' && !stop.why ? renderWhy(why) : ''}
${how ? `  <p class="howto"><a href="${how.href}"><span class="howto-l">${esc(how.label)} &rarr;</span><span class="howto-s">${esc(how.sub)}</span></a></p>` : ''}
  <p class="top"><a href="#map">Back to the map</a></p>
</section>`;
}

function renderPage() {
  const j = loadJourney();
  const stops = j.stops || [];
  const map = stops.map((s) => `<li><a href="#${esc(s.key)}"><span class="map-name">${esc(s.name)}</span><span class="map-when">${esc(s.when)}</span></a></li>`).join('\n');
  const body = stops.map((s, i) => renderStop(s, i + 1, j.whyFirst)).join('\n');
  return `${STYLE}
<div class="op-page">
  <article class="op">
    <header class="op-mast">
      <p class="op-eb">Network building, rethought</p>
      <p class="op-wm"><a href="/">(I know a) Guy</a></p>
    </header>
    <div class="op-c">
      <h1 class="op-t">${esc(j.title)}</h1>
      <p class="op-dek">${esc(j.lede)}</p>
      <hr class="op-r">
      <div class="op-body">
        <ol class="map" id="map">
${map}
        </ol>
${body}
      </div>
      <footer class="op-foot">
        <p>Your own progress through these stops is in your Wingguy portal, under Setup and help. Stuck anywhere? Ask your Claude "where are we up to?", or just reply to my email.</p>
        <p class="op-sign">- (I know a) Guy</p>
      </footer>
    </div>
    <div class="op-bar"></div>
  </article>
</div>`;
}

function pageMeta() {
  const j = loadJourney();
  return {
    title: `${j.title} - I Know A Guy`,
    description: j.lede,
  };
}

module.exports = { renderPage, pageMeta, HOW_TO };
