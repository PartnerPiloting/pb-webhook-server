// content-wingguy.js — Wingguy on LinkedIn (the AI-Blaze-style full-screen shell).
//
// Surfaces: a LinkedIn PROFILE page (/in/...) AND the MESSAGING surface (the full /messaging/ page or a
//   floating conversation bubble on any page) — where there's no profile page, Wingguy reads the open
//   thread's header (name + headline + /in/ link) and looks the person up in the Portal to enrich.
// Flow (matches Guy's AI Blaze muscle memory):
//   type a trigger (/wg, /wingguy, /wingman) INSIDE LinkedIn's "Write a message…" box  (or click the
//     teal launcher as a fallback)
//   -> a FULL-SCREEN overlay takes over (roomy, not cramped)
//   -> Wingguy reads the profile + the open thread and auto-routes:
//        no live reply yet -> THANKS-FOR-CONNECTING, auto-detecting the campaign template by keyword
//          (connection-request note / profile contains "fractional" -> \frac, else \tks; human override)
//        they've replied      -> REPLY (read the whole thread, draft the next move)
//   -> backend drafts in Guy's voice (Sonnet) -> shown editable in the overlay
//   -> "Insert into LinkedIn" drops it at the cursor in the message box and CLOSES the overlay
//   -> human edits + clicks send.
//
// FORK HYGIENE: every DOM id/class is namespaced `wingguy-*` and the UI is visually distinct (teal)
// so it never collides with the legacy "Network Accelerator" extension running side-by-side. This
// script deliberately does NOT carry the legacy messaging "Save to Portal" surface.

(function () {
  'use strict';

  // Guard against double-injection — but only against a LIVE copy. The background worker re-injects
  // this script into open LinkedIn tabs on install/update so a stale tab heals without a manual
  // refresh; the copy already sitting in that tab is almost always a DEAD one (Chrome invalidates the
  // old extension context the moment the new version loads), whose /wg listener can no longer reach
  // the worker. The old flat "already loaded → bail" therefore cancelled the self-heal and left the
  // tab answering every /wg with "Not signed in" (2026-08-13). So: ask the incumbent whether its
  // extension context still works. Alive → bail (never double-wire the listeners). Dead → tell it to
  // stand down and take the tab over.
  if (window.__wingguyLoaded) {
    let incumbentAlive = false;
    try { incumbentAlive = !!(window.__wingguyAlive && window.__wingguyAlive()); } catch (_) { incumbentAlive = false; }
    if (incumbentAlive) return;
    try { if (window.__wingguyStandDown) window.__wingguyStandDown(); } catch (_) {}
  }
  window.__wingguyLoaded = true;

  // How the NEXT injected copy tests whether this one is still usable: chrome.runtime.id goes
  // undefined the instant our context is invalidated, and every chrome.* call then throws.
  const extensionAlive = () => { try { return !!(chrome.runtime && chrome.runtime.id); } catch (_) { return false; } };
  window.__wingguyAlive = extensionAlive;

  // Set when a newer copy takes this tab over. Our listeners stay bound (we can't unbind another
  // copy's, and Chrome won't let a dead context clean up), so we check this at the one chokepoint
  // that matter — openPanel() and injectLauncher() — and stay silent instead of racing the live copy
  // for the panel (or leaving a dead launcher button on the page for it to find).
  let standDown = false;
  window.__wingguyStandDown = () => {
    standDown = true;
    try {
      document.getElementById('wingguy-overlay')?.remove();
      document.getElementById('wingguy-launcher-btn')?.remove(); // the live copy injects its own
    } catch (_) {}
  };

  const LAUNCHER_ID = 'wingguy-launcher-btn';
  const OVERLAY_ID = 'wingguy-overlay';
  const PANEL_ID = 'wingguy-panel'; // the modal inside the overlay; kept as the id the insert code excludes

  // Typed triggers (slash-prefixed only, so they never fire inside normal prose). Longest first so
  // "/wingguy" wins over "/wg" when both would match the tail.
  const TRIGGERS = ['/wingguy', '\\wingguy', '/wingman', '\\wingman', '/wg', '\\wg'];

  // ---- LinkedIn landmarks ---------------------------------------------------
  // Every CSS selector Wingguy uses to find something on a LinkedIn page lives here, and ONLY here.
  // LinkedIn renames these periodically; when that happens Wingguy goes looking for something that no
  // longer exists and comes back empty. Before this block that cost a release and every client
  // reinstalling — now the corrected value is a row in Postgres (wingguy_selectors) that reaches
  // everyone on their next page load.
  //
  // These built-in values are NOT a bootstrap — they are the permanent fallback. The server is only
  // ever asked "have any of these been corrected since you shipped?". No database, no network, an
  // expired token, a 500: all land on this object, and Wingguy behaves exactly as it did before any
  // of this existed. The store can make Wingguy better; it can never be why Wingguy stopped working.
  //
  // Values are comma-separated alternatives tried in order, so a correction can ADD the new markup
  // in front while leaving the old behind it — which matters because LinkedIn rolls changes out
  // gradually and two clients can be on different markup on the same day.
  const SELECTOR_DEFAULTS = {
    profile_name: 'main h1, h1.text-heading-xlarge, .pv-top-card h1, section.artdeco-card h1, main section h1, h1',
    profile_headline: 'div.text-body-medium.break-words, .pv-text-details__left-panel .text-body-medium, div.text-body-medium',
    profile_location: 'span.text-body-small.inline.t-black--light.break-words, .pv-text-details__left-panel .text-body-small',
    profile_top_card: '.pv-top-card, .ph5.pb5, main section',
    profile_about_spans: 'span[aria-hidden="true"]',
    // The Activity section (their recent posts) — the anchor ids LinkedIn has used, correctable from
    // the store when they rename again. readRecentActivity also has a heading-text fallback ("Activity")
    // that survives an id rename outright, so a store correction is a repair, not a rescue.
    profile_activity_anchor: '#content_collections, #recent_activity',
    // Candidate elements only — readRecentActivity keeps just the ones whose OWN text (not their
    // descendants') is a long run, which is what a post preview is on every build seen so far. The
    // 2026-08 markup dropped the aria-hidden duplication (verified live on a real profile), so the
    // attribute is kept first for old-build accounts but plain span/p carry the new build.
    profile_activity_items: 'span[aria-hidden="true"], span, p',
    // The Featured section — the posts they PINNED to their own profile. A separate section from
    // Activity, and for months the reader never looked at it: Priti Ahuja 2026-09-16 had the post
    // Guy wanted to open on sitting in Featured while Activity was showing her Comments tab, so
    // "recent posts: none found" was true of Activity and wrong about the profile. Featured is read
    // FIRST because a pinned post is the one they chose to lead with.
    profile_featured_anchor: '#featured, #content_collections_featured',
    profile_featured_items: 'span[aria-hidden="true"], span, p',
    // The deferred block About and Featured render inside (sdui build, 2026-08). It stays a 1px
    // placeholder until a real mouse-wheel scroll, and nothing a script does unlocks it - see
    // waitForDeferredCards. Its health row records whether it had rendered, not whether it exists.
    profile_deferred_cards: '[id^="profileCardsAboveActivity"]',
    convo_container: '.msg-overlay-conversation-bubble,.msg-convo-wrapper,.msg-thread,.msg-s-message-list-container,.scaffold-layout__detail',
    convo_header: 'header, [class*="overlay-bubble-header"], [class*="title-bar"], [class*="thread__header"], [class*="thread-header"]',
    message_group_name: '.msg-s-message-group__name, [class*="message-group__name"], [class*="event-listitem__name"]',
    message_timestamp: 'time, .msg-s-message-group__timestamp, [class*="timestamp"]',
    message_body: '.msg-s-event-listitem__body',
    message_group: '.msg-s-message-group, [class*="message-group"]',
    // Same landmark, looser: used where we're walking UP from a node and a generic list row is an
    // acceptable answer. Kept separate from message_group on purpose — widening that one to include
    // li/[role=listitem] would change which container the strict callers resolve to.
    message_group_item: '.msg-s-message-group, [class*="message-group"], li, [role="listitem"]',
    message_item: '.msg-s-event-listitem, .msg-s-message-list__time-heading, [class*="time-heading"]',
    message_item_row: '.msg-s-event-listitem',
    // NOTE: the editable-element scans elsewhere in this file ([contenteditable], textarea, input,
    // [role="textbox"]) are deliberately NOT here. They're web-platform attributes, not LinkedIn
    // class names — LinkedIn cannot rename them, so there is nothing for a correction to fix.
    bubble_open_composer: '.msg-overlay-conversation-bubble .msg-form',
    convo_pane: '.scaffold-layout__detail, .msg-overlay-conversation-bubble',
    convo_header_name: '.msg-thread__link-to-profile, .msg-overlay-bubble-header__title, .msg-entity-lockup__entity-title, [class*="overlay-bubble-header"] [class*="title"], [class*="title-bar"] [class*="title"], [class*="entity-lockup__entity-title"], [class*="entity-title"], h2, h3',
    message_time_heading: '.msg-s-message-list__time-heading, [class*="time-heading"]',
    message_surface: '.msg-form, .msg-overlay-conversation-bubble, .msg-overlay-bubble, .msg-convo-wrapper, .msgs-thread, .msg-overlay, .scaffold-layout__detail',
    message_send_surface: '.msg-form, .msg-form__send-toggle, .msg-overlay, .msg-overlay-conversation-bubble, .msgs-thread',
    composer_box: '[role="textbox"], [contenteditable="true"]',
    thread_open_marker: '.msg-overlay-conversation-bubble .msg-form, .msg-convo-wrapper, .msg-thread, .scaffold-layout__detail .msg-s-message-list-container',
  };

  // The live set, and where each value came from. SEL_SOURCE is not bookkeeping for its own sake:
  // when the store silently fails, Wingguy still works perfectly on defaults, so "it looks fine" is
  // exactly what a broken pipe looks like. This is the only way to tell the two apart.
  const SEL_VALUE = { ...SELECTOR_DEFAULTS };
  const SEL_SOURCE = {};
  Object.keys(SELECTOR_DEFAULTS).forEach((k) => { SEL_SOURCE[k] = 'default'; });
  let selectorStoreState = 'not-loaded';

  /** One landmark as a selector string (for querySelector / matches). */
  function selStr(key) {
    return SEL_VALUE[key] || SELECTOR_DEFAULTS[key] || '';
  }
  /** One landmark as an ordered list of alternatives (for qsFirst). */
  function selList(key) {
    return selStr(key).split(',').map((s) => s.trim()).filter(Boolean);
  }

  /** Ask the background worker for any corrections and merge them over the defaults. Never throws:
   *  every failure path leaves SEL_VALUE exactly as it shipped. */
  async function loadRemoteSelectors(force) {
    try {
      const data = await bg({ type: 'WG_GET_SELECTORS', force: !!force });
      selectorStoreState = (data && data.store) || 'unknown';
      const remote = (data && data.selectors) || {};
      let applied = 0;
      for (const [key, entry] of Object.entries(remote)) {
        // Ignore keys this build doesn't know about — an older extension must never be broken by a
        // landmark added for a newer one.
        if (!(key in SELECTOR_DEFAULTS)) continue;
        const value = entry && typeof entry === 'object' ? entry.value : entry;
        if (!value || typeof value !== 'string') continue;
        SEL_VALUE[key] = value.trim();
        SEL_SOURCE[key] = 'server';
        applied += 1;
      }
      if (applied) console.log(`[Wingguy] landmark corrections applied: ${applied} (store=${selectorStoreState})`);
      return applied;
    } catch (e) {
      selectorStoreState = 'unreachable';
      return 0;
    }
  }

  // ---- self-check ------------------------------------------------------------
  // Which landmarks are supposed to resolve on which surface. A landmark missing where it was never
  // expected (no message body on a profile page) is not a fault, and reporting it as one is how these
  // things become noise you learn to ignore. `soft: true` = genuinely optional even on its own
  // surface (not everyone writes an About section), so a miss is recorded but is not a symptom.
  const SELF_CHECK_PLAN = {
    profile: [
      { key: 'profile_name' },
      { key: 'profile_top_card' },
      { key: 'profile_headline', soft: true },
      { key: 'profile_location', soft: true },
      // Graded as "did the About READ get text", not "do the old-build aria-hidden spans exist".
      // The current build has no such spans and readAbout() has read the plain section text since
      // 2026-09-03, so the selector alone had 41 misses and 0 finds in six weeks while About was
      // being read fine - and on 2026-10-30 the monitor called that "likely moved". A real blinding
      // (section present, no text out) still files a miss here.
      { key: 'profile_about_spans', soft: true, within: 'about', readKey: 'aboutText' },
      // Posts went silently blind for months (worked early on, died with a markup change, nobody knew
      // — Guy noticed by absence, 2026-08-19). Soft because plenty of people genuinely never post,
      // but recorded so the monitor's cross-tenant zero-finds rule can catch the next blinding.
      { key: 'profile_activity_anchor', soft: true },
      { key: 'profile_activity_items', soft: true, within: 'activity' },
      // Featured is soft for the same reason Activity is — most people pin nothing — but graded so
      // the monitor sees it go blind rather than nobody noticing for a month (the Activity lesson).
      // Graded only when the page actually shows a "Featured" heading: the 24 Sep alarm was eight
      // profiles that had simply pinned nothing, and no selector row can fix an absent section.
      { key: 'profile_featured_anchor', soft: true, deferred: true, heading: /^featured\b/i },
      { key: 'profile_featured_items', soft: true, within: 'featured' },
      // Not a landmark: did LinkedIn's deferred About/Featured block render before we read? found =
      // the person scrolled first (or did when asked). Filed so the health read shows how often the
      // draft got About; the monitor leaves it out of the alerts (INFO_KEYS, server side).
      { key: 'profile_deferred_cards', soft: true },
    ],
    messaging: [
      { key: 'thread_open_marker' },
      { key: 'convo_container' },
      { key: 'convo_header', within: 'convo' },
      { key: 'message_group_name', within: 'convo', soft: true },
      { key: 'message_body', within: 'convo', soft: true },
      { key: 'composer_box', within: 'convo' },
    ],
  };

  /** The STRUCTURE sitting where a landmark used to be — tag names, class names, nothing else.
   *  Deliberately carries no page text: it travels off the client's machine, and the shape is all
   *  that's needed to work out the new selector. Same idea as dumpHeaderDiag below, but small enough
   *  to store and safe enough to send. */
  function shapeOf(root) {
    try {
      const scope = root || document.querySelector('main') || document.body;
      if (!scope) return '';
      const bits = [];
      // Crosses open shadow roots (marked "⇩shadow") — on the new-UI build the interesting
      // structure is ALL inside shadow trees, and a light-DOM-only sample came back empty exactly
      // when it was needed most. Depth-capped: a sample, not a census.
      const visit = (node, depth) => {
        if (!node || depth > 6 || bits.length >= 40) return;
        let nodes = [];
        try { nodes = node.querySelectorAll ? Array.from(node.querySelectorAll('*')) : []; } catch (_) {}
        for (const el of nodes) {
          if (bits.length >= 40) break;
          const cls = String(el.className || '');
          if (typeof el.className === 'string' && cls) {
            // Class names only, capped — enough to recognise LinkedIn's new naming, not enough to
            // reconstruct anything about the person on screen.
            bits.push(`${el.tagName.toLowerCase()}.${cls.split(/\s+/).slice(0, 3).join('.')}`.slice(0, 90));
          }
          if (el.shadowRoot) { bits.push('⇩shadow'); visit(el.shadowRoot, depth + 1); }
        }
      };
      visit(scope, 0);
      return Array.from(new Set(bits)).slice(0, 30).join(' | ').slice(0, 2000);
    } catch (_) {
      return '';
    }
  }

  /** Grade our own homework against the page we're actually on, and send the result home. Silent by
   *  design: nothing here ever reaches the screen. */
  async function runSelfCheck(surface, scopes) {
    const plan = SELF_CHECK_PLAN[surface];
    if (!plan) return [];
    const checks = [];
    let anyHardMiss = false;
    for (const item of plan) {
      // A landmark that lives INSIDE a container is only checkable when that container exists. The
      // first live health reports (2026-08-05) showed what falling back to the whole document does:
      // loose selectors match something irrelevant (convo_header "found" LinkedIn's page header) and
      // tight ones "miss" — both directions wrong, and wrong data is worse than none. No container,
      // no row: the containing landmark's own check already tells the story.
      let root = document;
      if (item.within === 'convo') { root = scopes && scopes.convo; if (!root) continue; }
      if (item.within === 'about') { root = scopes && scopes.about; if (!root) continue; }
      if (item.within === 'activity') { root = scopes && scopes.activity; if (!root) continue; }
      if (item.within === 'featured') { root = scopes && scopes.featured; if (!root) continue; }
      const deferred = (scopes && scopes.deferred) || null;
      // The deferred-block row itself: only meaningful on a build that has the block at all.
      if (item.key === 'profile_deferred_cards') {
        if (!deferred || !deferred.present) continue;
        checks.push({ key: item.key, surface, found: !!deferred.rendered, source: 'default', shape: '' });
        continue;
      }
      // A landmark inside the deferred block is not checkable until the block has rendered - the
      // person clicked before scrolling, and a miss here would say "moved" about furniture that has
      // not been unpacked yet (every Featured miss from 16 to 28 Sep 2026 was this).
      if (item.deferred && deferred && deferred.present && !deferred.rendered) continue;
      // An optional section that the page does not show at all (no heading) is absent, not moved.
      if (item.heading) {
        let shown = false;
        try { shown = deepQueryAll('h2, h3').some((el) => item.heading.test(cleanText(el.textContent))); } catch (_) { shown = false; }
        if (!shown) continue;
      }
      // Probe at the SAME depth as the scrape (light pass, then shadow walk) — a shallower check
      // would report misses for content the scrape happily reads on the new-UI build.
      let found = false;
      try { found = !!findByKey(item.key, root); } catch (_) { found = false; }
      // A landmark whose read has its own fallback (About: plain section text when the old-build
      // spans are gone) counts as found when the read came back with text. The selector is the
      // store-correctable half; the fallback is what the draft actually got.
      if (!found && item.readKey && scopes && scopes[item.readKey]) found = true;
      if (!found && !item.soft) anyHardMiss = true;
      checks.push({
        key: item.key,
        surface,
        found,
        source: SEL_SOURCE[item.key] || 'default',
        // Only pay for a shape sample when something actually failed.
        shape: found ? '' : shapeOf(item.within === 'convo' ? (scopes && scopes.convo) : null),
      });
    }
    try {
      await bg({
        type: 'WG_SELECTOR_HEALTH',
        checks,
        extensionVersion: (chrome.runtime.getManifest && chrome.runtime.getManifest().version) || '',
      });
    } catch (_) { /* health is never worth surfacing */ }
    if (anyHardMiss) console.log('[Wingguy] self-check: one or more expected landmarks did not resolve', checks);
    return checks;
  }

  /** What to TELL the person when a gap actually changes what they're about to get. Plain words, no
   *  diagnostics, and it says someone is already on it — a known issue is a very different feeling
   *  from a product quietly going vague on you. Only gaps that visibly affect the draft belong here;
   *  everything else stays in the silent health report. */
  function draftGapNotice(profile) {
    // Only on a profile read. In a thread the profile-only fields are blanked on purpose, so
    // checking them there would cry wolf on every single messaging turn.
    if (!profile || profile._wgSurface !== 'profile') return '';
    const gaps = [];
    if (!profile.about) gaps.push('their About section');
    if (!profile.headline) gaps.push('their headline');
    if (!gaps.length) return '';
    const what = gaps.length === 1 ? gaps[0] : `${gaps.slice(0, -1).join(', ')} and ${gaps[gaps.length - 1]}`;
    return `I couldn't read ${what}, so this draft is thinner than usual - I'm on it.`;
  }

  // LinkedIn BPR ("blended page rendering", 2026-07): after an SPA navigation the whole messaging
  // surface can render inside a full-viewport SAME-ORIGIN iframe (src /preload/?_bprMode=…) — the top
  // document holds nothing but that frame, so a top-frame-only script is blind to the composer and
  // /wg "silently does nothing until refresh". This script now runs in every linkedin.com frame
  // (manifest all_frames). Inside the frame, location is the meaningless /preload/ URL — the REAL
  // route lives on the top window, which same-origin lets us read. Cross-origin frames (ad iframes
  // never match the manifest anyway) fall back to their own location.
  function topLocation() {
    try { return window.top.location.href ? window.top.location : location; } catch (_) { return location; }
  }
  let currentUrl = topLocation().href;
  let templates = null; // cached [{ id, label, useWhen, detectionKeywords, isDefault }]
  let lastScrapeScoped = false; // did the last thread scrape isolate a single conversation container?

  // ---- page detection -------------------------------------------------------
  function isProfilePage() {
    return /^\/in\//.test(topLocation().pathname);
  }
  function isMessagingPage() {
    return /^\/messaging\//.test(topLocation().pathname);
  }
  // Normalise any LinkedIn profile href to a clean https://www.linkedin.com/in/<slug> (strip query/hash).
  function normalizeInUrl(href) {
    const m = String(href || '').match(/\/in\/([^/?#]+)/);
    return m ? `https://www.linkedin.com/in/${m[1]}` : '';
  }
  // Resolve LinkedIn's internal member-id URL (/in/ACoA…) to the real vanity /in/<slug>.
  // A message thread only ever links the ACoA form, and LinkedIn does NOT redirect it — a HEAD/GET
  // returns 200 on the ACoA URL itself, so the old "follow the redirect" resolve was a silent no-op
  // (it handed back the ACoA unchanged → lookup missed → save skipped). But the profile HTML embeds
  // the owner's "vanityName", so GET the page IN-PAGE (same-origin → the logged-in session is carried,
  // which a background-worker fetch can't guarantee) and read the slug out. Verified live 2026-07-01.
  async function resolveAcoaToVanity(acoaUrl) {
    try {
      const res = await fetch(acoaUrl, { method: 'GET', credentials: 'include' });
      if (!res.ok) return '';
      const html = await res.text();
      const m = html.match(/vanityName\\?":\\?"([a-zA-Z0-9\-]{2,100})/);
      return m ? `https://www.linkedin.com/in/${m[1]}` : '';
    } catch (_) {
      return '';
    }
  }
  // Read the lead's profile the PROVEN way (0.3.7, replacing 0.3.6's raw-HTML parser, which was
  // written against LinkedIn's old embedded-JSON format and read nothing from the new "sdui" pages):
  // the background worker opens the profile in a hidden tab, lets LinkedIn RENDER it, and this same
  // content script — auto-injected there — runs the ordinary scrapeProfile() on it. One reading path
  // everywhere, immune to embedded-format churn, and correctable from the selector store (DB row, no
  // reinstall) exactly like every other landmark. Used ONLY on the thin-profile path: opened from
  // Messages AND no Portal match — the one case where the drafter otherwise has nothing but a name
  // (and historically bluffed, Julian/Vinit 2026-08-12). Best-effort: any miss returns null and the
  // server's no-material guard keeps the draft honest-generic.
  async function fetchProfileExtras(profileUrl) {
    try {
      const p = await bg({ type: 'WG_SCRAPE_PROFILE_TAB', profileUrl });
      if (!p || (!p.about && !p.pageText && !p.headline)) {
        console.log('[Wingguy] thin-profile tab read: nothing usable came back for', profileUrl);
        return null;
      }
      console.log('[Wingguy] thin-profile tab read:', profileUrl, '→ headline:', p.headline ? 'yes' : 'no',
        '| about:', p.about ? `${p.about.length} chars` : 'no', '| pageText:', p.pageText ? `${p.pageText.length} chars` : 'no',
        '| posts:', Array.isArray(p.recentPosts) ? p.recentPosts.length : 0);
      // recentPosts used to be dropped right here — the hidden-tab scrape read them and this return
      // threw them away, so thin-path drafts never saw a post even when the read worked.
      return { headline: p.headline || '', about: p.about || '', location: p.location || '', pageText: p.pageText || '',
        experienceText: p.experienceText || '',
        recentPosts: Array.isArray(p.recentPosts) ? p.recentPosts : [] };
    } catch (e) {
      console.log('[Wingguy] thin-profile tab read failed:', e.message);
      return null;
    }
  }

  // The background worker's door into this content script (0.3.7): when this copy of the script is
  // running in the hidden read tab, the worker asks it to scrape the profile it is sitting on. Uses
  // the same scrapeProfile() as every user-facing draft — landmarks and all.
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message && message.type === 'WG_SCRAPE_SELF') {
      scrapeProfile()
        .then((profile) => sendResponse({ ok: true, profile }))
        .catch((e) => sendResponse({ ok: false, error: e.message }));
      return true; // async response
    }
    return undefined;
  });

  // Read the lead's LinkedIn Contact Info (email + phone) for the ENRICH step. Called ONLY after a create
  // or Guy's manual "grab their details" — never on an ordinary turn (Guy's cost rule 2026-07-08).
  //
  // DURABLE approach (2026-07-08): LinkedIn no longer serves contact info in a way we can fetch — the page
  // HTML doesn't contain it, and the classic Voyager API endpoint is 410 Gone; the data only exists once the
  // SPA renders the "Contact info" card. So the actual read happens in the BACKGROUND worker, which opens
  // that card in a background tab and reads the rendered modal DOM (what a human would see — immune to the
  // API/queryId churn that killed the fetch approach). This thin wrapper just delegates and returns
  // { email, phone } (either may be '').
  async function scrapeContactInfo(profileUrl) {
    try {
      const r = await bg({ type: 'WG_SCRAPE_CONTACT', profileUrl });
      const out = { email: (r && r.email) || '', phone: (r && r.phone) || '' };
      console.log('[Wingguy] contact-info (background tab read) → email:', out.email || '(none)', '| phone:', out.phone || '(none)');
      return out;
    } catch (e) {
      console.log('[Wingguy] contact-info scrape failed:', e.message);
      return { email: '', phone: '' };
    }
  }

  // Is a LinkedIn message thread actually open right now? True on the full /messaging/ detail pane AND
  // when a floating conversation bubble is expanded on ANY page (feed, profile, search, etc.). This is
  // what lets Wingguy offer itself from the messages, where there's no /in/ profile page in play.
  function hasOpenMessageThread() {
    return !!document.querySelector(selStr('thread_open_marker'))
      || !!newUiConvoFromDocument();  // new-UI build: structural match (guarded by the interop marker)
  }
  // When a visible BPR /preload/ iframe is carrying the surface, the copy of this script INSIDE that
  // frame owns it (composer, thread, send capture all live there). The top-frame copy must stand down:
  // its launcher would sit on top of the frame's and open a panel that can't see the thread.
  function bprFrameOwnsSurface() {
    if (window !== window.top) return false;          // we ARE the frame copy
    const f = document.querySelector('iframe[src*="/preload/"]');
    if (!(f && f.offsetWidth > 200 && f.offsetHeight > 200)) return false;
    // A floating bubble with an OPEN composer is the one surface the top document still owns on a
    // BPR page. (Not hasOpenMessageThread(): its structural new-UI matcher false-positives on the
    // collapsed bubble-chips drawer, which put a second launcher next to the frame copy's. The typed
    // /wg trigger is surface-independent, so a bubble the stricter check misses still works.)
    return !document.querySelector(selStr('bubble_open_composer'));
  }
  // Show the launcher / accept the /wg trigger on profiles AND on the messaging surface.
  function shouldShowLauncher() {
    // all_frames injects this script into EVERY same-origin iframe — including little widget/ad
    // iframes in the right rail — and topLocation() makes each of them think it's on the messaging
    // page, so each grew its own launcher (second Wingguy button inside a Promoted ad, 2026-07-28).
    // A sub-frame copy only ever owns the surface when it IS the BPR /preload/ carrier frame.
    if (window !== window.top && !/^\/preload\//.test(location.pathname)) return false;
    if (bprFrameOwnsSurface()) return false;
    return isProfilePage() || isMessagingPage() || hasOpenMessageThread();
  }

  // ---- small DOM helpers ----------------------------------------------------
  function qsFirst(selectors, root = document) {
    for (const sel of selectors) {
      const el = root.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  // Shadow-crossing variants of the readers above. The new-UI build (2026-08: now carrying even
  // PROFILE pages, inside the BPR frame) renders nearly everything inside open shadow roots, where
  // plain querySelector/getElementById see nothing — that's how the profile scrape went blind while
  // the messaging side (already on deepQueryAll) kept working. Selector ORDER still wins over depth:
  // the first selector in the list that matches anywhere beats a later one matching shallower.
  function deepQsFirst(selectors, root = document) {
    for (const sel of selectors) {
      const el = deepQueryAll(sel, root)[0];
      if (el) return el;
    }
    return null;
  }
  function deepGetById(id, root = document) {
    try { return root.getElementById ? root.getElementById(id) || deepQueryAll('#' + CSS.escape(id), root)[0] || null : deepQueryAll('#' + CSS.escape(id), root)[0] || null; } catch (_) { return null; }
  }
  // One landmark, looked up the way the scrape actually looks: cheap light-DOM pass first, shadow
  // walk only when that misses. The self-check MUST use this same function — if it probed shallower
  // than the scrape it would report misses for content the scrape happily reads, and vice versa.
  function findByKey(key, root = document) {
    return qsFirst(selList(key), root) || deepQsFirst(selList(key), root);
  }
  // The grounding-net fallback text, shadow roots included. body.innerText on the new-UI build is a
  // few hundred chars of chrome — the real page lives in shadow trees, which innerText never enters.
  // Slotted light-DOM content can be counted twice by this walk; harmless for a capped grounding
  // blob the model skims, so not worth the bookkeeping to dedupe.
  function deepInnerText(rootEl, cap = 6000) {
    const parts = [];
    let budget = cap * 2; // collect a little over, tidy below
    const visit = (node) => {
      if (budget <= 0 || !node) return;
      let hosts = [];
      try {
        const own = node.innerText || '';   // elements only — a shadow root has no innerText
        if (own) { parts.push(own); budget -= own.length; }
        // A shadow ROOT (or document) has no innerText — take its top-level children's instead.
        if (!own && node.children) {
          for (const c of node.children) {
            const t = c.innerText || '';
            if (t) { parts.push(t); budget -= t.length; }
            if (budget <= 0) break;
          }
        }
        hosts = node.querySelectorAll ? Array.from(node.querySelectorAll('*')).filter((e) => e.shadowRoot) : [];
      } catch (_) { /* keep walking */ }
      for (const h of hosts) { if (budget <= 0) break; visit(h.shadowRoot); }
    };
    visit(rootEl);
    return capText(parts.join('\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]+/g, ' ').trim(), cap);
  }
  function cleanText(t) {
    return (t || '').replace(/\s+/g, ' ').trim();
  }
  // ---- blockText (pure; tested by tests/wingguy-extension-message-linebreaks.test.js) ----
  // The text of a message bubble WITH a break wherever the lead pressed Enter. LinkedIn renders each
  // line of a message as its own <p> (or a <br>), and textContent glues adjacent elements together
  // with nothing in between - so "My email is" + "Craig.carolan@infocus.com.au" on two lines came out
  // as "My email isCraig.carolan@infocus.com.au", the address finder took "iscraig.carolan@..." and
  // the invite bounced (Craig Carolan, 2026-10-19). A line break is a word boundary; this walk puts
  // one back at every <br> and around every block element, so no two lines can ever fuse into one
  // word. cleanText then folds the breaks to single spaces (the record keeps one message per line).
  // A plain DOM walk, not innerText: innerText needs layout, which a bubble inside a closed or
  // collapsed container may not have, and it would silently drop to nothing.
  const WG_BLOCK_TAGS = new Set(['P', 'DIV', 'LI', 'UL', 'OL', 'BR', 'TR', 'TD', 'TH', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'PRE', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'HR']);
  function blockText(el) {
    if (!el) return '';
    const parts = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) { parts.push(node.nodeValue || ''); return; }
      if (node.nodeType !== 1 && node.nodeType !== 11) return; // element or shadow/document fragment
      const tag = node.tagName ? String(node.tagName).toUpperCase() : '';
      if (tag === 'SCRIPT' || tag === 'STYLE') return;
      if (tag === 'BR' || tag === 'HR') { parts.push('\n'); return; }
      const block = WG_BLOCK_TAGS.has(tag);
      if (block) parts.push('\n');
      const kids = node.childNodes ? Array.from(node.childNodes) : [];
      for (const k of kids) walk(k);
      if (block) parts.push('\n');
    };
    walk(el);
    return parts.join('');
  }
  // ---- end blockText ----
  // Cut a string to a length WITHOUT splitting an emoji in half. An emoji is two code units that
  // only mean anything as a pair, so counting characters and chopping can land between them — and a
  // lone half is not valid text. Anthropic rejects the whole request with a 400 before Claude reads
  // any of it, the panel can only say "couldn't reach Wingguy", and that thread then fails the same
  // way on every retry (Roland Illyes' group thread, 2026-09-07). Use this for ANY length cap on
  // scraped text: back off one character when the cut would land on the first half of a pair.
  function capText(t, max) {
    const s = String(t || '');
    if (s.length <= max) return s;
    const last = s.charCodeAt(max - 1);
    return s.slice(0, last >= 0xD800 && last <= 0xDBFF ? max - 1 : max);
  }
  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // LinkedIn lazy-renders profile sections (About/Experience aren't in the DOM until scrolled near).
  // Since the sdui build (2026-08) About and Featured render inside ONE deferred block,
  // div[id^="profileCardsAboveActivity"], that stays a 1px placeholder until the viewer scrolls with
  // the mouse wheel. Only a TRUSTED gesture unlocks it: window.scrollTo, scrollTop on the real
  // scroller (main#workspace), synthetic wheel / keydown / pointer events, even a real click all
  // leave it empty; one real wheel tick fills it instantly with no network call (proved 2026-09-29
  // on Guy's own profile and a stranger's). The old autoScrollToLoad() stepped window.scrollY - a
  // no-op on both counts - which is why About was blind on 40/40 profile reads and Featured on
  // 36/36 since the Featured read shipped, with the monitor reading it as a moved landmark.
  // The one thing that works is asking: the panel says "give the page one scroll", and this waits
  // for the block to fill. Below-Activity parts (Education, Skills...) are gated the same way;
  // Experience is not (it renders on load), which is why experienceText kept working.
  const DEFERRED_WAIT_MS = 10000;
  function deferredCardsState() {
    try {
      const wrap = findByKey('profile_deferred_cards');
      if (!wrap) return { present: false, rendered: false };
      return { present: true, rendered: wrap.offsetHeight > 1 || !!wrap.querySelector('section') };
    } catch (_) { return { present: false, rendered: false }; }
  }
  async function waitForDeferredCards() {
    const first = deferredCardsState();
    if (!first.present || first.rendered) return first;
    // Only worth waiting when a person is looking at the panel. The hidden read tab has nobody to
    // scroll, so there the read goes ahead without About - Activity and Experience still come through.
    const body = document.getElementById('wingguy-body');
    if (!body) return first;
    body.innerHTML = `<div class="wingguy-muted">LinkedIn hasn't loaded their About yet - give the page one scroll and I'll read it.</div>`;
    const until = Date.now() + DEFERRED_WAIT_MS;
    let state = first;
    while (Date.now() < until && !state.rendered) {
      await sleep(250);
      state = deferredCardsState();
    }
    if (state.rendered) await sleep(300);   // let the freshly rendered cards settle before the read
    console.log('[Wingguy] deferred cards (About/Featured):', state.rendered ? 'rendered' : 'still unrendered after the wait');
    body.innerHTML = `<div class="wingguy-muted">Reading this profile… (scanning the page)</div>`;
    return state;
  }

  // ---- profile scraping (best-effort, multiple fallbacks) -------------------
  // LinkedIn's DOM is volatile; selectors are intentionally redundant. In the productised
  // version these move to remote extension-config; for now sensible defaults + Copy fallback.
  // The lines under the person's name in the new-build top card, read as a sequence rather than by
  // position. Walks up from the name element to the block that also holds "Contact info" (the one
  // durable text on that card), then takes every <p> after the name in document order. Returns
  // { headline, location } - either may be '' when the card is not this shape (old build, or the
  // name element was not found), in which case the selector read stands.
  function readTopCardRun(nameEl) {
    const out = { headline: '', location: '' };
    try {
      if (!nameEl) return out;
      let card = nameEl;
      for (let i = 0; i < 10 && card; i++) {
        card = card.parentElement;
        if (card && /contact info/i.test(cleanText(card.textContent))) break;
      }
      if (!card) return out;
      const all = Array.from(card.querySelectorAll('h1, h2, p'));
      const idx = all.indexOf(nameEl);
      const lines = all.slice(idx + 1).filter((e) => e.tagName === 'P').map((e) => cleanText(e.textContent));
      const chip = (s) => !s || s.length <= 3
        || /^(?:he|she|they|ze|xe|hir)\s*\/\s*[a-z]+(?:\s*\/\s*[a-z]+)?$/i.test(s)
        || /^·?\s*\d(?:st|nd|rd|th)\+?$/i.test(s) || /^·$/.test(s)
        || /contact info/i.test(s) || /^https?:\/\//i.test(s) || /followers$/i.test(s) || /mutual connection/i.test(s);
      out.headline = lines.find((s) => !chip(s)) || '';
      const ci = lines.findIndex((s) => /contact info/i.test(s));
      if (ci > 0) {
        for (let j = ci - 1; j >= 0; j--) { if (!chip(lines[j])) { out.location = lines[j]; break; } }
        if (out.location === out.headline) out.location = '';
      }
    } catch (_) { /* best-effort */ }
    return out;
  }

  // The About section, on either build. Old markup: an element with id="about" whose section holds
  // the copy in aria-hidden spans. New (2026-08 sdui) markup: NO id anchors, hashed class names, and
  // the section is just an <h2>About</h2> followed by the copy - so the heading text is the only
  // durable hook. Found live 2026-09-03 (Peter Creeden): the id read returned nothing on a profile
  // with a 1,000-character About, and because the self-check skips a landmark whose container is
  // missing, About had been silently blank for every new-build profile since early August with
  // zero rows in the health table to show for it. Returns the section (or nearest text block).
  function findAboutSection() {
    const aboutAnchor = deepGetById('about');
    if (aboutAnchor) return aboutAnchor.closest('section') || aboutAnchor.parentElement;
    const h2 = deepQueryAll('h2, h3').find((el) => /^about$/i.test(cleanText(el.textContent)));
    if (!h2) return null;
    if (h2.closest('section')) return h2.closest('section');
    // No <section> wrapper: walk up to the first ancestor that holds more than the heading.
    let block = h2;
    for (let i = 0; i < 5 && block; i++) {
      block = block.parentElement;
      if (block && cleanText(block.textContent).length > cleanText(h2.textContent).length + 40) return block;
    }
    return null;
  }

  async function expandAboutSeeMore() {
    // Click the About section's "see more" so the full text is in the DOM before we read it. The
    // new build renders it as a bare "… more" span, not a "see more" button - match both.
    try {
      const section = findAboutSection();
      if (!section) return;
      const btn = Array.from(section.querySelectorAll('button, span[role="button"], span, a')).find((b) =>
        (b.children.length === 0 && /^(?:…\s*)?(?:see\s+)?more$/i.test(cleanText(b.textContent)))
        || /see more/i.test(b.getAttribute('aria-label') || '')
      );
      if (btn) {
        (btn.closest('button') || btn).click();
        await new Promise((r) => setTimeout(r, 300));
      }
    } catch (_) { /* non-fatal */ }
  }

  // Long messages in a thread render collapsed behind "…see more"; a collapsed bubble's
  // textContent IS the clipped text, and that clip is what got written to the record (a message
  // complete on LinkedIn was stored cut mid-sentence, 24 Jul 2026). Expand within the conversation
  // container before any scrape. Same restraint as expandAboutSeeMore: only ever the page the
  // user is already on.
  async function expandThreadSeeMore(rootEl) {
    try {
      const root = rootEl || document;
      const btns = Array.from(root.querySelectorAll('button, span[role="button"]')).filter((el) => {
        if (insideWingguy(el)) return false;
        const t = cleanText(el.textContent) || '';
        const al = el.getAttribute('aria-label') || '';
        return /^(?:…\s*)?see more$/i.test(t) || /see more/i.test(al);
      });
      if (!btns.length) return;
      btns.slice(0, 40).forEach((b) => { try { b.click(); } catch (_) { /* one dud must not stop the rest */ } });
      await sleep(300);
    } catch (_) { /* non-fatal */ }
  }

  function readAbout() {
    const section = findAboutSection();
    if (!section) return '';
    // Old build: the copy is duplicated into spans marked aria-hidden="true" (LinkedIn's a11y trick).
    const spans = Array.from(section.querySelectorAll(selStr('profile_about_spans')))
      .map((s) => cleanText(s.textContent))
      .filter(Boolean);
    if (spans.length) {
      const text = Array.from(new Set(spans)).filter((t) => t.toLowerCase() !== 'about').join(' ');
      if (text) return capText(text, 4000);
    }
    // New build: no marked spans at all - the copy is plain text under the heading, with the
    // "… more" toggle and a "Top skills" sub-block inside the same section. Take the visible text,
    // drop the heading, drop the toggle, cut at Top skills. Proven live 2026-09-03: 1,003 clean
    // characters from a profile the old read returned nothing for.
    let text = cleanText(section.innerText || section.textContent) || '';
    text = text.replace(/^\s*about\s*/i, '').replace(/\s*(?:…\s*)?(?:see\s+)?(?:more|less)\s*$/i, '');
    const skills = text.search(/\bTop skills\b/);
    if (skills > 0) text = text.slice(0, skills);
    return capText(text.replace(/\s+/g, ' ').trim(), 4000);
  }

  // The Activity section (their recent post previews). Three-layer find: the store-correctable id
  // anchors, then a heading-text fallback — an h2/h3 that starts with "Activity", deep-walked
  // because the new-UI build renders profile sections inside shadow roots. The old version of this
  // read (plain getElementById + light-DOM spans) went blind on the new markup and, being outside
  // the self-check, STAYED blind for months — hence the section handle is also returned, so the
  // self-check can grade the item read inside the real container.
  function findActivitySection() {
    const anchor = findByKey('profile_activity_anchor');
    let section = anchor ? (anchor.closest('section') || anchor.parentElement) : null;
    if (!section) {
      // \b not $: the a11y build duplicates heading text ("Activity Activity"), and some builds
      // append the follower count to the same heading element.
      const h = deepQueryAll('h2, h3').find((el) => /^activity\b/i.test(cleanText(el.textContent)));
      if (h) section = h.closest('section') || h.parentElement;
    }
    return section;
  }

  // Chrome and attribution lines are dropped ONLY when short: "Guy Wilson reposted this" and
  // "1,234 followers" are noise, but a real post that happens to contain "commented on" or
  // "10,000 followers" is exactly the material we're after — and post previews are long. A real
  // preview also usually ENDS in "…see more", so that tail is stripped, never used to drop the item.
  // (The deep activity-page read is the place for proper original-vs-repost handling; this is the
  // free glance at what's already on the page.)
  const ACTIVITY_ATTRIBUTION = /\b(reposted this|liked this|liked by|commented on|celebrates this|loves this|finds this|replied to)\b/i;
  const ACTIVITY_CHROME = /(\d[\d,.]*\s*(followers?|comments?|reposts?|reactions?|impressions?)\b|^(show all|create a post|load more|activity)\b)/i;

  // An element's OWN text — direct text nodes only, none of its descendants'. The post preview is
  // a leaf text span on every build seen so far; wrapper elements (whose textContent is the whole
  // card — post + headline + counts concatenated) yield nothing under this read, which is what
  // makes it markup-proof: no attribute or class is trusted, just "where does the long text live".
  function ownText(el) {
    try {
      return cleanText(Array.from(el.childNodes)
        .filter((n) => n.nodeType === 3).map((n) => n.textContent).join(''));
    } catch (_) { return ''; }
  }

  // The Featured section — posts, links and documents the person pinned to their own profile.
  // Same three-layer find as Activity: the anchor id, then a heading that starts with "Featured",
  // deep-walked for the shadow-root build.
  function findFeaturedSection() {
    const anchor = findByKey('profile_featured_anchor');
    let section = anchor ? (anchor.closest('section') || anchor.parentElement) : null;
    if (!section) {
      const h = deepQueryAll('h2, h3').find((el) => /^featured\b/i.test(cleanText(el.textContent)));
      if (h) section = h.closest('section') || h.parentElement;
    }
    return section;
  }

  // The shared harvest: long leaf-text runs inside a section, minus the person's own name/headline
  // and minus short chrome. Deliberately does NOT cap the count — the merge in readPostMaterial
  // does that, so Featured and Activity compete for the same three slots instead of each taking three.
  function harvestPostText(section, itemsKey, exclude) {
    if (!section) return [];
    const excl = (exclude || []).map((s) => cleanText(s).toLowerCase()).filter(Boolean);
    return deepQueryAll(selStr(itemsKey), section)
      .map((el) => ownText(el).replace(/(…|\.\.\.)?\s*see more$/i, '').trim())
      .filter((t) => t && t.length > 25
        && !excl.includes(t.toLowerCase())
        && !(t.length < 120 && (ACTIVITY_ATTRIBUTION.test(t) || ACTIVITY_CHROME.test(t))));
  }

  function readRecentActivity(sectionOut, exclude) {
    const section = findActivitySection();
    if (sectionOut) sectionOut.section = section || null;
    // The person's own name/headline repeat on every activity card — exclude them by value.
    return harvestPostText(section, 'profile_activity_items', exclude);
  }

  function readFeatured(sectionOut, exclude) {
    const section = findFeaturedSection();
    if (sectionOut) sectionOut.featured = section || null;
    return harvestPostText(section, 'profile_featured_items', exclude);
  }

  // What the drafter gets as "their recent posts". Featured first: a pinned post is the one they
  // chose to lead with, and it is also the one that survives LinkedIn parking the Activity section
  // on the Comments tab (Priti Ahuja 2026-09-16 — Featured held the post, Activity held comments).
  function readPostMaterial(scopeOut, exclude) {
    const featured = readFeatured(scopeOut, exclude);
    const activity = readRecentActivity(scopeOut, exclude);
    return Array.from(new Set(featured.concat(activity))).slice(0, 3).map((t) => capText(t, 400));
  }

  // Name fallbacks for when LinkedIn's DOM selectors miss (markup shifts, or the messaging
  // overlay is open over the profile). On an /in/ page we can almost always recover a name from
  // the page title or the URL slug, so the panel proceeds rather than dead-ending.
  function nameFromTitle() {
    let t = (document.title || '').split('|')[0].trim();   // "Jane Doe" or "(3) Jane Doe"
    t = t.replace(/^\(\d+\)\s*/, '').trim();               // strip notification count
    return t && !/^linkedin$/i.test(t) ? t : '';
  }
  function nameFromSlug() {
    const m = topLocation().pathname.match(/^\/in\/([^/]+)/);
    if (!m) return '';
    let parts = decodeURIComponent(m[1]).split('-').filter(Boolean);
    // Drop trailing id-ish tokens (LinkedIn appends a hash/number to disambiguate slugs).
    while (parts.length > 1) {
      const last = parts[parts.length - 1];
      if (/\d/.test(last) || /^[0-9a-f]{6,}$/i.test(last)) parts.pop();
      else break;
    }
    return parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
  }

  // On a /messaging/ page the rich profile (About/posts) isn't loaded, but the open thread's HEADER
  // carries the participant's name, headline and a link to their /in/ profile. Read those so CONTEXT
  // shows the right person and the email lookup (by /in/ URL) works. Scoped to the conversation the
  // user is acting in (the box they typed /wg in), else the active detail pane. DOM-fragile by nature
  // — logs a diagnostic when it can't find a clean name so the selectors can be locked from real DOM.
  // Dump the header DOM once when we can't cleanly read a name — so the exact selectors can be locked
  // from the real (bubble vs full-page) markup instead of guessing.
  function dumpHeaderDiag(root) {
    try {
      const bits = [];
      (root || document).querySelectorAll('h1,h2,h3,[class*="title"],[class*="entity-title"],[class*="lockup"],a[href*="/in/"]').forEach((e) => {
        const t = cleanText((e.getAttribute && e.getAttribute('aria-label')) || e.textContent).slice(0, 40);
        const href = e.getAttribute && e.getAttribute('href');
        bits.push(`${e.tagName}[${String(e.className || '').slice(0, 44)}]${href ? ' href=' + String(href).slice(0, 46) : ''}: ${t}`);
      });
      console.log('[Wingguy] HEADER DIAG (paste this to fix the name):', bits.slice(0, 20));
    } catch (e) { console.log('[Wingguy] header diag failed:', e.message); }
  }

  // NEW-UI header: the container's single <h2> is the participant's name (it is NOT a link there).
  // The /in/ URL comes from the message rows' profile links — but rows link BOTH sides of the
  // conversation (the coach's own "View Guy's profile" links too), so the pick is name-matched against
  // the header: only links whose text/aria carries the participant's first name qualify. Those links
  // are the internal /in/ACoA… form — the existing resolveAcoaToVanity step downstream un-scrambles
  // them (verified working against the new build, 2026-07-06).
  function scrapeNewUiHeader(convo) {
    const h2 = convo.querySelector('h2');
    const name = cleanText(h2 && h2.textContent);
    if (!looksLikeName(name)) return null;
    const first = name.split(/\s+/)[0].toLowerCase();
    const urls = [...convo.querySelectorAll('a[href*="/in/"]')].filter((a) => {
      const t = cleanText(a.getAttribute('aria-label') || a.textContent).toLowerCase();
      return first && t.includes(first);
    }).map((a) => normalizeInUrl(a.getAttribute('href'))).filter(Boolean);
    const profileUrl = urls.find((u) => !/\/in\/ACoA/i.test(u)) || urls[0] || '';
    return { name, headline: '', profileUrl };
  }

  // "New message" COMPOSE pane: the recipient exists ONLY as a typeahead chip — there is no /in/ link
  // to them anywhere in the pane (their thread rows, if any, are the coach's own sends). The chip is
  // the identity there; selectors are a wide net because the pill markup varies across builds.
  function composeRecipientNames(scope) {
    const names = [];
    const sels = [
      '.msg-connections-typeahead__added-recipients li',
      '[class*="typeahead"] [class*="pill"]',
      '[class*="added-recipient"]',
      // Bare .artdeco-pill is used all over LinkedIn (skills, banners) — a false hit in a normal
      // thread would wrongly flip us into compose-pane mode, so only take pills in a recipient row.
      '[class*="compose"] .artdeco-pill',
      '[class*="recipient"] .artdeco-pill',
    ];
    for (const sel of sels) {
      let nodes = [];
      try { nodes = scope.querySelectorAll(sel); } catch (_) { continue; }
      for (const n of nodes) {
        if (insideWingguy(n)) continue;
        // The pill's remove glyph can ride along in textContent ("Adrian Rampoldi ×") — strip it.
        const t = cleanText(n.textContent).replace(/[×✕]+$/, '').trim();
        if (looksLikeName(t) && !names.some((x) => x.toLowerCase() === t.toLowerCase())) names.push(t);
      }
      if (names.length) break; // most-specific selector that produced chips wins
    }
    return names;
  }

  // The signed-in user's own name, from the global-nav "Me" avatar alt. Used to refuse
  // obviously-self /in/ links in the URL pick below — never to choose one — and (0.3.29) sent with
  // every call that acts as the client, so a Wingguy signed in as somebody else is refused.
  // The messaging surface can live in a same-origin iframe with no nav of its own, so fall back to
  // the top page. '' when it can't be read, which every caller treats as "can't tell".
  function selfNavName() {
    const docs = [document];
    try { if (window.top && window.top !== window && window.top.document) docs.push(window.top.document); } catch (_) { /* cross-origin parent */ }
    for (const doc of docs) {
      for (const sel of ['img.global-nav__me-photo', '.global-nav__me img[alt]', '[class*="global-nav__me"] img[alt]']) {
        const img = doc.querySelector(sel);
        const t = cleanText(img && img.getAttribute('alt'));
        if (looksLikeName(t)) return t;
      }
    }
    return '';
  }

  // ---- dedupeParticipants (pure; tests/wingguy-extension-group-dedupe.test.js lifts this block) ----
  // One person, one entry. On the full /messaging/thread/ page LinkedIn links the SHORT name on every
  // bubble ("Sam") and the full name in the thread header ("Sam Trattles"), so a plain 1:1 with Sam
  // Trattles came through as "Group: Sam, Sam Trattles" (2026-10-09) - and a group flag changes what
  // the server does, not just the wording. Names are compared as PEOPLE: case and punctuation are
  // ignored, and a name that is the first word(s) of another is the same person, folded into the
  // longer entry (which keeps the better profile link). "You" and the signed-in coach - full name,
  // first name, or either as the start of the other - are dropped. [{ name, profileUrl }] in, same
  // shape out, in order of first appearance. No DOM, no other helpers: it must stay liftable as text.
  function dedupeParticipants(list, selfName) {
    const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
    const startsWith = (short, long) => !!short && !!long && short !== long && (long + ' ').startsWith(short + ' ');
    const samePerson = (a, b) => a === b || startsWith(a, b) || startsWith(b, a);
    const vanity = (u) => !!u && !/\/in\/ACoA/i.test(u);
    const self = norm(selfName);
    const selfFirst = self.split(' ')[0] || '';
    const out = [];
    for (const raw of Array.isArray(list) ? list : []) {
      const name = String((raw && raw.name) || '').replace(/\s+/g, ' ').trim();
      const key = norm(name);
      if (!key || key === 'you') continue;
      if (self && (key === selfFirst || samePerson(key, self))) continue;
      const url = String((raw && raw.profileUrl) || '');
      const hit = out.find((e) => samePerson(e.key, key));
      if (!hit) { out.push({ key, name, profileUrl: url }); continue; }
      if (startsWith(hit.key, key)) { hit.key = key; hit.name = name; }
      if (url && (!hit.profileUrl || (vanity(url) && !vanity(hit.profileUrl)))) hit.profileUrl = url;
    }
    return out.map((e) => ({ name: e.name, profileUrl: e.profileUrl }));
  }
  // ---- end dedupeParticipants ----
  // ---- GROUP threads (introductions live here — "Ann, Dimitri, and you") ----------------------
  // Every participant other than the signed-in user, read off the conversation's own profile links
  // (each message row links its sender). Returns [{ name, profileUrl }] in order of first
  // appearance; profileUrl may be the internal /in/ACoA form (callers resolve it) or '' when a
  // sender has no link in view.
  function threadParticipants(convo, groupTitle) {
    const self = selfNavName().toLowerCase();
    const selfFirst = self.split(/\s+/)[0] || '';
    const out = [];
    const seen = new Map(); // lower-cased name → entry
    const add = (rawName, href) => {
      let t = cleanText(rawName);
      const vm = t.match(/^view\s+(.+?)[’']s\s+profile$/i);
      if (vm) t = vm[1];
      if (!looksLikeName(t) || /profile/i.test(t)) return;
      const low = t.toLowerCase();
      if (self && (low === self || (selfFirst && low === selfFirst))) return;
      const u = normalizeInUrl(href);
      const cur = seen.get(low);
      if (cur) {
        // Prefer a vanity link over the internal member-id form when both are seen.
        if (u && (!cur.profileUrl || (/\/in\/ACoA/i.test(cur.profileUrl) && !/\/in\/ACoA/i.test(u)))) cur.profileUrl = u;
        return;
      }
      const e = { name: t, profileUrl: u };
      seen.set(low, e); out.push(e);
    };
    let links = [];
    try { links = [...(convo || document).querySelectorAll('a[href*="/in/"]')]; } catch (_) {}
    for (const a of links) {
      if (insideWingguy(a)) continue;
      const img = a.querySelector ? a.querySelector('img[alt]') : null;
      add(a.getAttribute('aria-label') || a.textContent || (img && img.getAttribute('alt')), a.getAttribute('href'));
    }
    // Fold the same person's short and full names into one entry ("Sam" + "Sam Trattles"), and drop
    // the coach again by person rather than by exact string. The head count below is of PEOPLE.
    const people = dedupeParticipants(out, self);
    // The group heading names the others by first name ("Ann, Dimitri, and you"). When it does,
    // keep only those — it is the surest way to drop the coach's own row links when the nav name
    // couldn't be read, and any stray link to a third profile mentioned in a message.
    if (isGroupTitle(groupTitle)) {
      const firsts = headingFirstNames(groupTitle);
      const kept = people.filter((p) => firsts.includes(p.name.toLowerCase().split(/\s+/)[0]));
      if (kept.length) return kept;
    }
    return people;
  }
  // Is this conversation a GROUP (3+ people)? True on a group heading, or on two-plus other
  // participants when the coach's own name is known (so their own row links can't fake a group).
  // "Two-plus" counts distinct people - threadParticipants has already folded one person's short
  // and full names together, so a 1:1 can never read as a group of two (Sam Trattles, 2026-10-09).
  // Returns { title, participants, primary } or null.
  function detectGroupThread(convo) {
    if (!convo) return null;
    let title = '';
    try { const h = convo.querySelector('h2, h3, [class*="title"]'); title = cleanText(h && h.textContent); } catch (_) {}
    let participants = threadParticipants(convo, title);
    let thread = [];
    try { thread = isNewUiConvoContainer(convo) ? scrapeNewUiThread(convo) : scrapeOpenThread(); } catch (_) {}
    // A participant is someone who has SPOKEN in this thread (a sender), unless the heading itself
    // names the group. A profile link pasted inside a message ("have a look at John's profile") must
    // never make John a participant — or get the conversation saved onto John's record.
    const senders = new Set(thread.map((m) => String(m.sender || '').toLowerCase().trim()).filter((x) => x && x !== 'unknown'));
    const spoke = (p) => { const low = p.name.toLowerCase(); const first = low.split(/\s+/)[0]; return senders.has(low) || [...senders].some((x) => x.split(/\s+/)[0] === first); };
    if (!isGroupTitle(title)) participants = participants.filter(spoke);
    const isGroup = isGroupTitle(title) || (!!selfNavName() && participants.length >= 2);
    if (!isGroup) return null;
    // Whose reply is this? The LAST person other than the coach to speak — in an introduction that is
    // the person being introduced, once they've said hello. Falls back to the first participant.
    let primary = null;
    for (let i = thread.length - 1; i >= 0 && !primary; i--) {
      const s = String(thread[i].sender || '').toLowerCase();
      if (!s || s === 'unknown') continue;
      primary = participants.find((p) => s === p.name.toLowerCase() || s.split(/\s+/)[0] === p.name.toLowerCase().split(/\s+/)[0]) || null;
    }
    if (!primary) primary = participants[0] || null;
    console.log('[Wingguy] GROUP thread:', JSON.stringify(title), '| participants:',
      participants.map((p) => `${p.name}${p.profileUrl ? '' : ' (no link)'}`).join(', ') || '(none read)', '| replying to:', primary ? primary.name : '(nobody)');
    return { title, participants, primary };
  }
  // Un-scramble each participant's internal /in/ACoA link to the vanity slug (in place).
  async function resolveParticipantUrls(participants) {
    for (const p of participants || []) {
      if (p.profileUrl && /\/in\/ACoA/i.test(p.profileUrl)) {
        const real = await resolveAcoaToVanity(p.profileUrl);
        if (real && !/\/in\/ACoA/i.test(real)) p.profileUrl = real;
      }
    }
    return participants;
  }

  function scrapeMessagingHeader(containerOpt) {
    // NOTE: .isConnected (not document.contains) — the messaging composer lives in an open shadow root,
    // and document.contains() can't see into shadow DOM, so it wrongly reported the box as "gone" and we
    // fell back to the profile behind the bubble. isConnected traverses shadow boundaries.
    const anchor = (lastFocusedEditable && lastFocusedEditable.isConnected) ? lastFocusedEditable : null;
    const convo = containerOpt || (anchor && closestConversationContainer(anchor)) ||
      document.querySelector(CONVO_SELECTORS()) || newUiConvoFromDocument();
    // GROUP thread (an introduction, typically): there is no single "person this thread is with".
    // Hand back the roster plus the person we're replying to AS the identity, so everything
    // downstream (CRM match, email lookup, capture, the draft) works on a real person — never on
    // the group heading (Ann/Dimitri, 2026-09-02).
    const grp = detectGroupThread(convo);
    if (grp) {
      const p = grp.primary || { name: '', profileUrl: '' };
      return { name: p.name, headline: '', profileUrl: p.profileUrl, group: grp };
    }
    if (convo && isNewUiConvoContainer(convo)) {
      const h = scrapeNewUiHeader(convo);
      if (h) { console.log('[Wingguy] messaging-header (new-UI) →', h.name, '|', h.profileUrl || '(no /in/ url)'); return h; }
      console.log('[Wingguy] messaging-header (new-UI) — could not read a name from the container; falling through.');
    }
    const pane = (convo && (convo.closest(selStr('convo_pane')) || convo)) || document;
    // Scope to the header region so we don't pull a name/link out of a message bubble body.
    const header = pane.querySelector(selStr('convo_header')) || pane;

    // NAME and URL are read SEPARATELY — in an overlay bubble the name is a heading (text, not a link) and
    // the /in/ link is usually the avatar (no text). Requiring both on one element (the old bug) missed it.
    // Name: a compose pane's recipient chip first (the ONLY place the recipient exists there), then
    // header title/heading text (validated to look like a name), then a named /in/ link as fallback.
    let name = '';
    const recipients = composeRecipientNames(pane);
    const isComposePane = recipients.length > 0;
    if (recipients.length === 1) {
      name = recipients[0];
      console.log('[Wingguy] compose-pane recipient chip →', name);
    } else if (recipients.length > 1) {
      console.log('[Wingguy] compose pane has MULTIPLE recipient chips (group message) — no single identity:', recipients.join(', '));
    }
    const nameSelectors = selList('convo_header_name');
    if (!name && !isComposePane) {
      for (const sel of nameSelectors) {
        for (const el of header.querySelectorAll(sel)) {
          const t = cleanText(el.getAttribute('aria-label') || el.textContent);
          if (looksLikeName(t)) { name = t; break; }
        }
        if (name) break;
      }
    }
    const self = selfNavName();
    if (!name && !isComposePane) {
      for (const a of pane.querySelectorAll('a[href*="/in/"]')) {
        const t = cleanText(a.getAttribute('aria-label') || a.textContent);
        // Never adopt the coach's own name off their message rows' links.
        if (looksLikeName(t) && (!self || t.toLowerCase() !== self.toLowerCase())) { name = t; break; }
      }
    }
    // URL: prefer a VANITY slug. LinkedIn message headers often link to the internal member-id form
    // (/in/ACoAAB...), which won't match the vanity URL stored in the Portal → the lookup misses. Only fall
    // back to an internal one if that's all there is (the capture path resolves it to the vanity URL before
    // looking the lead up). The pick is guarded (Adrian Rampoldi, 2026-08-01 — "first /in/ link in the pane"
    // grabbed the coach's own "View Guy's profile" row link, attributing the thread to the coach):
    //   1. a link that name-matches the person this thread is with wins;
    //   2. failing that, any link EXCEPT one carrying the signed-in user's own name;
    //   3. in a compose pane, NO fallback at all — the recipient has no /in/ link there (chip only), so
    //      every link in the pane is someone else. No URL → the rescue card, prefilled with the chip name.
    let profileUrl = '';
    const inLinks = [...header.querySelectorAll('a[href*="/in/"]'), ...pane.querySelectorAll('a[href*="/in/"]')];
    const accText = (a) => {
      const img = a.querySelector ? a.querySelector('img[alt]') : null;
      return (cleanText(a.getAttribute('aria-label') || a.textContent) || cleanText(img && img.getAttribute('alt'))).toLowerCase();
    };
    const firstNameOf = (n) => String(n || '').trim().split(/\s+/)[0].toLowerCase();
    const wantFirst = firstNameOf(name);
    const selfFirst = firstNameOf(self);
    const candidates = inLinks.map((a) => ({ u: normalizeInUrl(a.getAttribute('href')), t: accText(a) })).filter((c) => c.u);
    const pickVanityFirst = (list) => { const hit = list.find((c) => !/\/in\/ACoA/i.test(c.u)) || list[0]; return hit ? hit.u : ''; };
    if (wantFirst) profileUrl = pickVanityFirst(candidates.filter((c) => c.t.includes(wantFirst)));
    if (!profileUrl && !isComposePane) {
      const excludeSelf = selfFirst && selfFirst !== wantFirst;
      profileUrl = pickVanityFirst(excludeSelf ? candidates.filter((c) => !c.t.includes(selfFirst)) : candidates);
    }

    // Headline (best-effort) from the header subtitle / lockup near the name.
    let headline = '';
    for (const sel of ['[class*="title-bar__subtitle"]', '[class*="entity-lockup__entity-info"]', '[class*="entity-lockup__subtitle"]', '[class*="__occupation"]']) {
      const t = cleanText((header.querySelector(sel) || pane.querySelector(sel) || {}).textContent);
      if (t && t.length < 200 && !/active now|online|reachable|· $/i.test(t)) { headline = t; break; }
    }

    if (!name || /^messaging$/i.test(name)) {
      console.log('[Wingguy] messaging-header scrape WEAK — name:', JSON.stringify(name), 'url:', profileUrl || '(none)', '— paste the HEADER DIAG below.');
      dumpHeaderDiag(header);
    } else {
      console.log('[Wingguy] messaging-header →', name, '|', headline || '(no headline)', '|', profileUrl || '(no /in/ url)');
    }
    return { name, headline, profileUrl };
  }

  // The conversation the user is acting in, if any — the thread that contains the box they typed /wg in
  // (or last focused). Crucially this is non-null even on a /in/ PROFILE page when a message bubble is
  // floating over it: that's how we tell "Deepti's bubble open on Todd's profile" (act on Deepti) from
  // "just Todd's profile" (act on Todd). document.contains guards a stale, since-closed bubble.
  function activeThreadContainer() {
    // NOTE: .isConnected (not document.contains) — the messaging composer lives in an open shadow root,
    // and document.contains() can't see into shadow DOM, so it wrongly reported the box as "gone" and we
    // fell back to the profile behind the bubble. isConnected traverses shadow boundaries.
    const anchor = (lastFocusedEditable && lastFocusedEditable.isConnected) ? lastFocusedEditable : null;
    return anchor ? closestConversationContainer(anchor) : null;
  }

  // The whole page's visible text, shadow-aware. On the new-UI build body.innerText is a few
  // hundred chars of chrome; the real text sits in shadow trees, so fall through to the
  // shadow-crossing walk when the plain read comes up thin.
  function readPageTextNow() {
    const mainEl = document.querySelector('main') || document.body;
    let pageText = capText((mainEl.innerText || '')
      .replace(/\n{3,}/g, '\n\n').replace(/[ \t]+/g, ' ').trim(), 6000);
    if (pageText.length < 500) {
      const deepText = deepInnerText(document.body);
      if (deepText.length > pageText.length) pageText = deepText;
    }
    return pageText;
  }

  // The Experience section on its own, because pageText never reaches it.
  //
  // pageText is the whole profile capped at 6000 chars from the TOP, and the top card, About and the
  // activity feed use that up long before Experience. Measured on prod 2026-09-17: every profile
  // logged came back at exactly 6000 chars with no "Experience" heading in it at all — so the
  // lead's city, which LinkedIn states plainly under their current role, could never be read. The
  // server had a working parser and an empty haystack.
  //
  // Sent as its own field and used ONLY by that server-side parser — it is not added to the profile
  // block, so it costs nothing in the prompt. Raising the 6000 cap instead would have paid for the
  // whole page in tokens to reach one line of it, and would still break on a longer profile.
  // Set by readExperienceTextNow and sent with the scrape, so a failed read names its own cause in
  // the server log instead of costing another round trip. Two of those today was two too many.
  let lastExperienceDiag = '';

  // Find the "Experience" heading and take everything after it. Matching is done per line AFTER
  // trimming, NOT with an anchored /^experience$/m: innerText carries non-breaking spaces and stray
  // leading/trailing spaces that a strict anchor fails on, silently, with no way to tell that from
  // "the section isn't there" (2026-09-17 - my first attempt did exactly this).
  // LinkedIn prints many labels TWICE - a visible span and a screen-reader span, adjacent, with no
  // line break - so innerText yields "ExperienceExperience", "Sep 2026 - Present · 1 moSep 2026 -
  // Present · 1 mo", "Greater Perth Area · HybridGreater Perth Area · Hybrid". Prod diagnostic on
  // Helia Singh, 2026-09-17: word=main (the word IS on the page) but heading=none (no line is
  // exactly "Experience"). A line that is its own first half repeated is that doubling, and the
  // first half is the real text. Tolerates a single space between the halves too.
  function undouble(s) {
    const n = s.length;
    if (n < 4) return s;
    if (n % 2 === 0) { const h = n / 2; if (s.slice(0, h) === s.slice(h)) return s.slice(0, h); }
    else { const h = (n - 1) / 2; if (s[h] === ' ' && s.slice(0, h) === s.slice(h + 1)) return s.slice(0, h); }
    return s;
  }

  function experienceSliceFrom(raw) {
    const text = String(raw || '').replace(/ /g, ' ');
    // Every line trimmed and un-doubled BEFORE matching, and sent to the server that way, so the
    // server's own strict "Experience" anchor and date-range regex see clean text.
    const lines = text.split('\n').map((l) => undouble(l.replace(/\s+/g, ' ').trim()));
    const idx = lines.findIndex((l) => l.toLowerCase() === 'experience');
    if (idx === -1) return '';
    // From the heading, far enough to cover the current role plus a few below it. The server anchors
    // on the "… - Present" date range, which is not always the first entry listed.
    return capText(lines.slice(idx).join('\n').trim(), 3000);
  }

  function readExperienceTextNow() {
    const mainEl = document.querySelector('main') || document.body;
    const mainText = String(mainEl.innerText || '');
    let slice = experienceSliceFrom(mainText);
    let source = slice ? 'main' : '';
    let deepText = '';
    if (!slice) {
      // ALWAYS look deeper before giving up. The new-UI build renders the profile inside open shadow
      // roots, where a plain innerText read goes blind - the same reason readPageTextNow has a
      // shadow-crossing fallback. But that one only fires when the plain read comes up SHORT, which
      // it does not here: the top card and About fill it while Experience sits in a shadow tree,
      // unseen. Length is the wrong test; whether we actually found the heading is the right one.
      // 60k, NOT the 6000 default: that default is the whole reason we are here. Experience sits
      // below the top card, About and the activity feed, so a 6000-char budget stops short of it
      // every time - which is exactly how pageText has been failing since the feature was written.
      // We only keep 3000 chars from the heading; the big budget is about reaching it at all.
      deepText = String(deepInnerText(document.body, 60000) || '');
      slice = experienceSliceFrom(deepText);
      source = slice ? 'deep' : 'none';
    }
    const seen = /experience/i.test(mainText) ? 'main' : (/experience/i.test(deepText) ? 'deep' : 'nowhere');
    // The actual lines that carry the word, so a miss shows the real rendering instead of a
    // guess about it. Up to three, 80 chars each. This text already travels as pageText.
    const sample = (seen === 'deep' ? deepText : mainText).split('\n')
      .map((l) => l.replace(/\s+/g, ' ').trim()).filter((l) => /experience/i.test(l))
      .slice(0, 3).map((l) => l.slice(0, 80)).join(' | ');
    lastExperienceDiag = `main=${mainText.length}ch deep=${deepText.length}ch heading=${source} word=${seen} lines=<${sample}>`;
    return slice;
  }

  async function scrapeProfile() {
    // If the user is acting inside a message thread — including a floating conversation bubble open OVER
    // someone else's /in/ profile — the person meant is the one in the THREAD, not the profile behind it.
    const inThread = isMessagingPage() || !!activeThreadContainer();
    console.log('[Wingguy] scrapeProfile: inThread=', inThread, '(msgPage=', isMessagingPage(), 'bubble/thread=', !!activeThreadContainer(), ')');
    // About/Featured only render after a real scroll (see waitForDeferredCards). Ask, wait, then read.
    let deferred = { present: false, rendered: false };
    if (!inThread) {
      deferred = await waitForDeferredCards();
      await expandAboutSeeMore();
    }
    // findByKey = light-DOM pass then shadow walk. The new-UI build renders the whole profile
    // inside open shadow roots, where the old plain reads went blind (name from the URL slug,
    // empty About, "draft thinner than usual" on every new-UI profile — first seen live 2026-08-05).
    const nameEl = findByKey('profile_name');
    let name = cleanText(nameEl && nameEl.textContent);
    let nameSource = name ? 'page' : '';
    if (!name) { name = nameFromTitle(); if (name) nameSource = 'title'; }
    if (!name) { name = nameFromSlug(); if (name) nameSource = 'url'; }

    // Headline + location: search the top card (anchored on the name element when found, else the
    // top-card container). Junk risk is bounded because pageText below is the real grounding net.
    // A deep-found nameEl's .closest('section') stays within its own shadow tree — still anchored.
    const topCard = (nameEl && nameEl.closest('section')) ||
      findByKey('profile_top_card') || document;
    const headlineEl = findByKey('profile_headline', topCard);
    let headline = cleanText(headlineEl && headlineEl.textContent);
    const locationEl = findByKey('profile_location', topCard);
    let location = cleanText(locationEl && locationEl.textContent);
    // New-build top card (2026-09-03, live on Aaron Dormer / Peter Creeden): the name is an <h2>
    // followed by a run of <p>s - pronoun chip, "· 1st", "· 2nd", THEN the headline, company,
    // location, "·", "Contact info". A position-based selector ("first p after the name") lands on
    // the pronoun chip, which is how "He/Him" reached a record as a headline. Read the run by
    // MEANING instead: skip the chips and take the first real line; location is the last real
    // line before "Contact info". Only overrides a selector read that is empty or is itself a chip.
    if (!inThread) {
      const chip = (s) => !s || s.length <= 3
        || /^(?:he|she|they|ze|xe|hir)\s*\/\s*[a-z]+(?:\s*\/\s*[a-z]+)?$/i.test(s)
        || /^·?\s*\d(?:st|nd|rd|th)\+?$/i.test(s) || /^·$/.test(s)
        || /contact info/i.test(s) || /^https?:\/\//i.test(s) || /followers$/i.test(s) || /mutual connection/i.test(s);
      const tc = readTopCardRun(nameEl);
      if (chip(headline) && tc.headline) headline = tc.headline;
      if (chip(location) && tc.location) location = tc.location;
    }

    // RAW FALLBACK: the whole profile's visible text. Robust to LinkedIn's class churn — when the
    // structured selectors miss, the model still gets real content to hook on (like AI Blaze does).
    const pageText = readPageTextNow();
    // Blank here in a thread, because the Experience on screen belongs to whoever is behind the
    // bubble. The samePerson branch below re-reads it alongside About/pageText when the bubble is
    // over the lead's OWN profile - the routine "open profile -> Message -> /wg" flow. 0.3.24 and
    // 0.3.25 blanked it here and never re-read it, so on that flow pageText arrived (re-read below)
    // and experienceText did not: the exact "pageText=6000ch experienceText=0ch" in the prod log
    // (Helia Singh, 2026-09-17). The read was fine; it simply never ran on the surface Guy uses.
    // Belt and braces: this is a nice-to-have field on a read that everything else depends on, so a
    // surprise from LinkedIn's DOM must cost the city, never the whole scrape.
    let experienceText = '';
    try { experienceText = inThread ? '' : readExperienceTextNow(); }
    catch (e) { console.log('[Wingguy] experience read failed (continuing):', e.message); }
    if (!inThread) {
      console.log('[Wingguy] experience read:', experienceText ? `${experienceText.length} chars` : 'NONE', '|', lastExperienceDiag);
    }

    // Activity read keeps its section handle so the self-check below grades the item read inside
    // the real container — and so the console line can carry a shape sample when the read is blind
    // on a page that clearly has the section (that's the paste-to-Guy diagnostic).
    const activityScope = { section: null, featured: null };
    const recentPosts = inThread ? [] : readPostMaterial(activityScope, [name, headline]);
    if (!inThread) {
      console.log('[Wingguy] post read: activity=', !!activityScope.section, '| featured=', !!activityScope.featured,
        '| posts:', recentPosts.length,
        activityScope.section && !recentPosts.length ? '| shape: ' + shapeOf(activityScope.section) : '');
    }

    const base = {
      name,
      headline,
      location,
      profileUrl: location_origin_path(),
      about: readAbout(),
      recentPosts,
      pageText,
      experienceText,
      experienceDiag: inThread ? '' : lastExperienceDiag,
      nameSource,
      // Which surface this was read from. The gap notice needs it: in a thread the profile-only
      // fields are deliberately blanked below (they belong to the person behind the bubble, not the
      // one you're writing to), so without this every messaging turn would claim it couldn't read an
      // About section that was never meant to be there.
      _wgSurface: inThread ? 'messaging' : 'profile',
    };

    // Grade our own homework on the page we just read. Not awaited and never surfaced — this is the
    // silent half. The half the person sees is draftGapNotice(), rendered with the context header.
    try {
      runSelfCheck(inThread ? 'messaging' : 'profile', {
        // Same container resolution as the thread reader: classic selectors, then the new-UI
        // structural matcher. If neither finds one, the convo-scoped checks are skipped, not
        // checked against the whole document (see runSelfCheck).
        convo: document.querySelector(CONVO_SELECTORS()) || newUiConvoFromDocument() || null,
        // Same finder the read uses (heading-text fallback included), so a profile that HAS an
        // About now produces a health row for the spans landmark even on the new build - which is
        // exactly the blindness the id-only scope hid for a month.
        about: findAboutSection(),
        // What the About read actually returned. The spans landmark is graded found when this has
        // text, because the new build has no marked spans and the read falls back to section text.
        aboutText: base.about || '',
        activity: activityScope.section,
        featured: activityScope.featured,
        // Whether LinkedIn's deferred About/Featured block had rendered when we read. Unrendered =
        // the person clicked before scrolling, and nothing in that block is checkable.
        deferred,
      }).catch(() => {});
    } catch (_) { /* a self-check must never break a scrape */ }

    // When acting in a thread, the page values are usually the WRONG person: on /messaging/ the h1
    // is the messaging UI ("Messaging"); on a bubble-over-profile the h1 is the profile BEHIND the
    // bubble (Todd, not Deepti). Override name/headline/URL from the open thread's header — and
    // blank the profile-only fields UNLESS the bubble is over the SAME person's own profile (the
    // routine "open their profile → Message → /wg" flow, Luke 2026-08-19): there the page reads are
    // the right person and throwing them away cost exactly the post material this flow exists for.
    if (inThread) {
      const h = scrapeMessagingHeader();
      const pageName = cleanText(nameEl && nameEl.textContent) || nameFromTitle();
      const samePerson = !!(isProfilePage() && h.name && pageName
        && h.name.trim().toLowerCase() === pageName.trim().toLowerCase());
      if (h.name) { base.name = h.name; base.nameSource = 'messaging-header'; }
      if (h.headline) base.headline = h.headline;
      if (h.profileUrl) base.profileUrl = h.profileUrl;
      if (h.group) {
        // Roster goes up with the profile so the server can say who is on file and who isn't.
        const participants = await resolveParticipantUrls(h.group.participants || []);
        base.group = { title: h.group.title || '', participants, replyTo: h.name || '' };
        base.nameSource = 'group-thread';
        const me = participants.find((p) => p.name === h.name);
        if (me && me.profileUrl) base.profileUrl = me.profileUrl;
      }
      if (samePerson) {
        // The deferred-block wait was skipped above (messaging surface), so run it now against the
        // profile behind the bubble and re-read. Header stays the name authority.
        await waitForDeferredCards();
        await expandAboutSeeMore();
        base.about = readAbout();
        base.recentPosts = readPostMaterial(activityScope, [base.name, base.headline]);
        base.pageText = readPageTextNow();
        // Experience follows the same rule as pageText: same person behind the bubble, same page,
        // so read it here too. This is the line 0.3.24/0.3.25 were missing.
        try { base.experienceText = readExperienceTextNow(); base.experienceDiag = lastExperienceDiag; }
        catch (e) { console.log('[Wingguy] experience read failed (continuing):', e.message); }
        // Tells startChat the real page was already read, so the About/pageText half of the
        // hidden-tab read is not worth repeating. It deliberately does NOT claim the post read was
        // conclusive: it used to, on the reasoning that "zero posts here means they genuinely have
        // none" — which was wrong twice over (Featured was never read, and LinkedIn can park
        // Activity on the Comments tab), and it suppressed the one retry that would have found the
        // post. Zero posts now still earns the hidden-tab read; posts found still skip it.
        base._wgPageKept = true;
        base._wgPostsKept = base.recentPosts.length > 0;
        console.log('[Wingguy] bubble over the same person\'s profile — page reads kept | about:',
          base.about ? `${base.about.length} chars` : 'no', '| posts:', base.recentPosts.length);
      } else {
        base.about = '';
        base.recentPosts = [];
        base.pageText = '';
        base.experienceText = '';
        base.experienceDiag = '';
        // Location too (Wayne Merry, 2026-08-27). On /messaging/ there is no top card, so the
        // profile_location selector matches whatever small grey text it finds first — it returned a
        // bare "Australia" for a lead whose record said "Blackburn, Victoria, Australia", and the
        // server then kept the junk over the real value. A wrong location is worse than none: none is
        // honest and the CRM fills it, wrong silently picks the wrong timezone and reads confident.
        base.location = '';
      }
    }
    // Un-scramble the internal /in/ACoA… member-id URL to the vanity slug ONCE, here at the source, so
    // EVERY downstream consumer (context display, lead + email lookups, booking, the invite link) works on
    // the messaging surface — where the header only ever exposes the ACoA form. Doing it here means no
    // individual call site can forget to resolve. See journal 2026-07-01 (the Deepti booking miss).
    if (base.profileUrl && /\/in\/ACoA/i.test(base.profileUrl)) {
      const real = await resolveAcoaToVanity(base.profileUrl);
      if (real && !/\/in\/ACoA/i.test(real)) { console.log('[Wingguy] scrapeProfile resolved internal URL →', real); base.profileUrl = real; }
    }
    return base;
  }

  function location_origin_path() {
    const l = topLocation(); // in a BPR frame, own location is the meaningless /preload/ URL
    return l.origin + l.pathname.replace(/\/$/, '');
  }

  // Read the OPEN LinkedIn message thread (the overlay you pop, or the /messaging pane), labelling
  // who said what. Messages are grouped: one .msg-s-message-group__name per run of bubbles from the
  // same sender, so we carry the last seen name forward across grouped continuations.
  // Which conversation container to read. LinkedIn can have SEVERAL message bubbles open at once, so a
  // page-wide query mixes threads together (Vera + Doug bug, 2026-06-26). Scope to the ONE conversation
  // anchored on the box the user is acting in (the composer they typed /wg in or sent from).
  // A function, not a const: the landmark corrections land AFTER this file is evaluated, so a
  // captured string here would freeze the shipped default and quietly ignore every fix.
  function CONVO_SELECTORS() { return selStr('convo_container'); }

  // Walk one step up the tree, crossing OPEN shadow boundaries (a shadow root's parent is the root;
  // hop to its .host to continue in the outer tree). Plain .closest() can't cross shadow boundaries.
  function ascendNode(node) {
    if (!node) return null;
    const p = node.parentNode;
    if (p) return (p.nodeType === 11 && p.host) ? p.host : p; // 11 = ShadowRoot/DocumentFragment
    return node.host || null;
  }
  // ---- NEW-UI (2026-07 rollout) structural matchers --------------------------
  // LinkedIn's rebuilt messaging renders inside a shadow root under [data-testid="interop-shadowdom"]
  // with MACHINE-GENERATED class names (e.g. _3bc34f41) — every .msg-* selector is dead there, and the
  // names churn per deploy so they can never be relied on. What IS stable is structure + semantics:
  // the composer is [role="textbox"] (aria-label "Write a message…"), the thread header is an <h2>
  // with the participant's name, message rows carry a name link + <time> + <p> content, and day
  // separators are <time> elements too. So the new-UI adapter matches STRUCTURE, not classes:
  // a conversation container = the SMALLEST element holding both the header <h2> and a composer.
  // (Exactly ONE h2 — the multi-thread drawer and the page body hold several, so they never match.)
  function isNewUiConvoContainer(node) {
    if (!node || node.nodeType !== 1 || !node.querySelectorAll) return false;
    try {
      if (node.matches && node.matches(CONVO_SELECTORS())) return false;      // classic path owns these
      if (node === document.body || node === document.documentElement) return false;
      if (node.querySelectorAll('h2').length !== 1) return false;
      return !!node.querySelector(selStr('composer_box'));
    } catch (_) { return false; }
  }
  // Any open new-UI conversation on the page, anchored on a visible composer (a send/typed trigger can
  // only happen where a composer exists). Guarded by the cheap interop marker so classic pages skip the
  // deep walk entirely.
  function newUiConvoFromDocument() {
    if (!document.querySelector('[data-testid="interop-shadowdom"]')) return null;
    const boxes = deepQueryAll(selStr('composer_box'))
      .filter((el) => isVisible(el) && !insideWingguy(el) && isMessageEditableSafe(el));
    const box = boxes[boxes.length - 1];                                    // most-recently-opened thread
    return box ? closestConversationContainer(box) : null;
  }
  function closestConversationContainer(el) {
    let node = el, steps = 0;
    while (node && steps++ < 300) {
      if (node.nodeType === 1 && node.matches) {
        try { if (node.matches(CONVO_SELECTORS())) return node; } catch (_) {}
        if (isNewUiConvoContainer(node)) return node;                       // new-UI: smallest h2+composer wrapper
      }
      node = ascendNode(node);
    }
    return null;
  }

  // Best-effort sender for a message item. The sender name lives in the message GROUP header (avatar
  // alt-text / name node / profile link) that wraps a run of items. Class names vary across LinkedIn
  // builds and the overlay bubble, so cast a wide net and validate the text actually looks like a name.
  function looksLikeName(t) {
    // "profile" blocks LinkedIn's row-link text ("View Guy's profile") — that once leaked through as a
    // person's "name" and prefilled the rescue card with junk (Adrian Rampoldi capture, 2026-08-01).
    return !!t && t.length >= 2 && t.length < 60 && /[A-Za-z]/.test(t) &&
      !/(message|reaction|status|sent the following|edited|open the options|see more|today|yesterday|active now|profile|· )/i.test(t) &&
      !isThreadHeading(t);
  }
  // A thread heading is LinkedIn's roster line, not a person — and it reads the same shape whether
  // the thread has two people or ten ("Ann Smith and you 2 people in this conversation";
  // "Ann, Dimitri, and you 3 people in this conversation", Guy 2026-09-02). It used to pass as a
  // name, so the CRM lookup searched for someone called "ann, … conversation", the chat said the
  // lead was "not in the CRM" (both were), and the rescue card offered to create a lead with that
  // junk title. Every heading is rejected as a name — that part never depended on the head count.
  function isThreadHeading(t) {
    return /(\band you\b|people in this conversation|^\d+\s+people\b)/i.test(String(t || ''));
  }
  // A GROUP is a heading with THREE OR MORE people in it. The head count is what separates an
  // introduction from an ordinary 1:1 — without it every normal reply was labelled "Group:" and the
  // capture toast said "Group thread" (Guy 2026-09-05), because a 1:1 heading also ends in "and you
  // 2 people in this conversation". Prefer LinkedIn's own count; when the heading omits it, count
  // the names listed before "you".
  function isGroupTitle(t) {
    const s = String(t || '');
    if (!isThreadHeading(s)) return false;
    const m = s.match(/(\d+)\s+people\b/i);
    if (m) return Number(m[1]) >= 3;
    return headingFirstNames(s).length >= 2;
  }
  // The others named in a heading, lower-cased ("Ann, Dimitri, and you …" → ['ann', 'dimitri']).
  function headingFirstNames(t) {
    return String(t || '').replace(/\d+\s+people in this conversation/i, '')
      .split(/,|\band\b/).map((x) => cleanText(x).toLowerCase()).filter((x) => x && x !== 'you');
  }
  function senderForItem(item) {
    const group = item.closest(selStr('message_group_item')) || item;
    const cands = [];
    group.querySelectorAll('img[alt]').forEach((im) => cands.push(im.getAttribute('alt')));            // avatar alt = name
    group.querySelectorAll(selStr('message_group_name'))
      .forEach((e) => cands.push(e.textContent));
    group.querySelectorAll('a[href*="/in/"]').forEach((a) => cands.push(a.getAttribute('aria-label') || a.textContent));
    for (const c of cands) {
      const t = cleanText(c);
      if (looksLikeName(t)) return t;
    }
    return '';
  }

  // Best-effort message time ("5:41 PM"). LinkedIn shows it in the group header / a <time> element;
  // grouped consecutive messages share the header time, so the caller carries the last seen time
  // forward. Falls back to scanning the item text for an H:MM AM/PM token.
  function timeForItem(item) {
    const group = item.closest(selStr('message_group')) || item;
    const tnode = group.querySelector(selStr('message_timestamp')) ||
      item.querySelector('time, [class*="timestamp"]');
    let raw = cleanText(tnode && ((tnode.getAttribute && tnode.getAttribute('aria-label')) || tnode.textContent));
    let m = raw.match(/\d{1,2}:\d{2}\s*(?:AM|PM)/i);
    if (m) return m[0].replace(/\s+/g, ' ');
    m = cleanText(item.textContent).match(/\b\d{1,2}:\d{2}\s*(?:AM|PM)\b/i);
    return m ? m[0].replace(/\s+/g, ' ') : '';
  }

  // When every sender came back Unknown, dump the structure once so we can lock the right selector
  // from the real DOM (paste the console line). Shadow-aware ancestor walk + nearby name candidates.
  function dumpSenderDiag(items) {
    try {
      const first = items[0];
      if (!first) return;
      const ancestors = [];
      let n = first, steps = 0;
      while (n && steps++ < 10) {
        if (n.nodeType === 1) ancestors.push((n.tagName || '') + '.' + String(n.className || '').trim().replace(/\s+/g, '.').slice(0, 70));
        n = ascendNode(n);
      }
      let scope = first;
      for (let i = 0; i < 4 && ascendNode(scope); i++) scope = ascendNode(scope);
      const names = [];
      if (scope && scope.querySelectorAll) {
        scope.querySelectorAll('img[alt], a[href*="/in/"], [class*="name"]').forEach((e) => {
          const t = cleanText((e.getAttribute && e.getAttribute('alt')) || e.textContent);
          if (t) names.push(`${e.tagName}[${String(e.className || '').slice(0, 36)}]: ${t.slice(0, 40)}`);
        });
      }
      console.log('[Wingguy] SENDER DIAG (paste this to fix names):\n ancestors:', ancestors, '\n name-candidates:', names.slice(0, 14));
    } catch (e) { console.log('[Wingguy] sender diag failed:', e.message); }
  }

  // Read the OPEN LinkedIn thread for the conversation the user is acting in. Shadow-aware (the newer
  // messaging build renders inside open shadow roots) AND scoped to a single conversation container so
  // multiple open bubbles don't bleed into one another.
  // NEW-UI thread reader: walk the container's <time> / profile-link / <p> nodes in document order.
  // <time> with an H:MM is a message time; <time> without one is a DAY separator ("Saturday", "Today").
  // A name-ish profile link sets the sender (rows link the sender; "View X's profile" strips to X;
  // grouped continuations carry the last sender forward). <p> elements are the message text — multiple
  // <p>s sharing a parent are ONE multi-paragraph message. Composer content is excluded.
  // ---- sighting (pure; tested by tests/thread-reader.test.js) ----
  // What the scrape SAW, in page order, with no judgement applied - sent to the server beside the
  // usual answer so the server can do the reading itself (0.3.43; utils/threadReader.js on the
  // server says why and documents each event). Step 1 is a trial: the server only compares its
  // reading with ours. `sighting` is non-null only while a capture that the server asked for is
  // scraping, so every other scrape, and every client the server has not switched on, runs exactly
  // the code it ran before. Nothing in here may throw into a scrape.
  let sighting = null; // { ui, events, over, parents, n }
  const SIGHTING_MAX_EVENTS = 4000;
  const SIGHTING_MAX_CHARS = 400000;
  function newSighting() {
    return { ui: '', events: [], over: false, parents: (typeof WeakMap === 'function' ? new WeakMap() : null), n: 0 };
  }
  function see(ev) {
    try {
      if (!sighting) return;
      if (sighting.events.length >= SIGHTING_MAX_EVENTS) { sighting.over = true; return; }
      sighting.events.push(ev);
    } catch (_) { /* never in the scrape's way */ }
  }
  // Which parent a paragraph sits in, as a small number: paragraphs sharing one are one message.
  function seeGroup(el) {
    try {
      if (!sighting || !el || !sighting.parents) return 0;
      let g = sighting.parents.get(el);
      if (!g) { g = ++sighting.n; sighting.parents.set(el, g); }
      return g;
    } catch (_) { return 0; }
  }
  // The finished sighting for one save, or undefined when there is none to send. `now` is injectable.
  function buildSeen(s, info = {}, now = new Date()) {
    try {
      if (!s) return undefined;
      if (s.over) return { v: 1, skipped: 'too many events', n: s.events.length };
      let tz = '';
      try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (_) { /* optional */ }
      const seen = {
        v: 1,
        ui: s.ui || '',
        events: s.events,
        today: [now.getFullYear(), now.getMonth() + 1, now.getDate()],
        at: now.toISOString(),
        tz,
        header: { name: String(info.name || ''), profileUrl: String(info.profileUrl || '') },
        send: { proven: info.sendProven === true },
      };
      const size = JSON.stringify(seen).length;
      if (size > SIGHTING_MAX_CHARS) return { v: 1, skipped: 'too big', n: size };
      return seen;
    } catch (_) { return undefined; }
  }
  // ---- end sighting ----

  function scrapeNewUiThread(convo) {
    if (sighting) sighting.ui = 'new';
    const out = [];
    let lastSender = '', curDay = '', lastTime = '';
    let buf = null; // { sender, day, time, parent, parts[] } — merges sibling <p>s into one message
    const flush = () => {
      if (buf && buf.parts.length) out.push({ sender: buf.sender || 'Unknown', text: buf.parts.join('\n'), day: buf.day, time: buf.time });
      buf = null;
    };
    // Every element in document order, not just <time>/<a>/<p>: a day label is recognised by what it
    // says (dayLabelOf) wherever LinkedIn put it, outside the message text itself. See dayLabels.
    const labelsSeen = [], unreadable = [];
    const setDay = (label) => { if (label !== curDay) labelsSeen.push(label); curDay = label; };
    for (const node of convo.querySelectorAll('*')) {
      if (insideWingguy(node) || node.closest(selStr('composer_box'))) continue;
      if (node.tagName === 'TIME') {
        const t = cleanText(node.textContent);
        if (sighting) see({ k: 't', x: t });
        const m = t.match(/\d{1,2}:\d{2}\s*(?:AM|PM)?/i);
        if (m) lastTime = m[0].replace(/\s+/g, ' ');
        else if (t) { const label = dayLabelOf(t); if (label) setDay(label); else if (t.length < 30) unreadable.push(t); }
        flush();
        continue;
      }
      if (node.tagName === 'A' && /\/in\//.test(node.getAttribute('href') || '')) {
        let t = cleanText(node.getAttribute('aria-label') || node.textContent);
        if (sighting) see({ k: 'a', x: t });
        const vm = t.match(/^view\s+(.+?)[’']s\s+profile$/i);
        if (vm) t = vm[1];
        if (looksLikeName(t) && !/profile/i.test(t)) { if (buf && buf.sender !== t) flush(); lastSender = t; }
        continue;
      }
      if (node.tagName === 'P') {
        const text = cleanText(node.textContent);
        if (!text) continue;
        if (sighting) see({ k: 'p', x: text, g: seeGroup(node.parentElement) });
        if (buf && buf.parent === node.parentElement) buf.parts.push(text);
        else { flush(); buf = { sender: lastSender, day: curDay, time: lastTime, parent: node.parentElement, parts: [text] }; }
        continue;
      }
      // Any other LEAF whose text is a day label, outside a message paragraph ("Today" as a message is
      // a message). This is the read that does not depend on LinkedIn's element choice.
      if (node.childElementCount === 0 && !node.closest('p')) {
        if (sighting) { const raw = cleanText(node.textContent); if (raw && raw.length <= 30) see({ k: 'l', x: raw }); }
        const label = dayLabelOf(node.textContent);
        if (label) { setDay(label); flush(); }
      }
    }
    flush();
    if (unreadable.length) console.warn('[Wingguy] day labels I could not read (dates may be inherited):', unreadable);
    console.log('[Wingguy] thread day labels (new-UI):', labelsSeen);
    return out;
  }

  // The conversation container the next scrape would read from — exposed so callers can expand
  // "…see more" inside it BEFORE scraping. A remembered box LinkedIn has since detached (composers
  // are re-rendered after a send) must not anchor it — closestConversationContainer would walk the
  // DETACHED old tree and read a stale copy of the thread. Only a still-connected box counts.
  function currentThreadContainer(anchorEl) {
    const anchor = anchorEl || ((lastFocusedEditable && lastFocusedEditable.isConnected) ? lastFocusedEditable : null) || deepActiveElement();
    return anchor ? closestConversationContainer(anchor) : null;
  }

  function scrapeOpenThread(anchorEl) {
    const container = currentThreadContainer(anchorEl);
    if (container && isNewUiConvoContainer(container)) {
      lastScrapeScoped = true;
      const out = scrapeNewUiThread(container);
      console.log('[Wingguy] thread scrape (new-UI):', { items: out.length, firstSender: out[0] && out[0].sender, firstTime: out[0] && out[0].time });
      return out;
    }
    lastScrapeScoped = !!container;
    if (sighting) sighting.ui = 'classic';
    const root = container || document;
    // Walk EVERY element in document order. A message row carries text, sender and time; a day label
    // sets the day every later row falls under (real dates on the record). Sender/time carry forward
    // across a group's continuation bubbles (only the first bubble shows the name/time). A day label
    // is recognised by what it says (dayLabelOf) as well as by LinkedIn's heading class, so a markup
    // change cannot silently blind the scrape to "Today" again (Craig Carolan, 2026-11-04 - see the
    // dayLabels block).
    const nodes = deepQueryAll('*', root);
    const rowSel = selStr('message_item_row'), headSel = selStr('message_time_heading'), bodySel = selStr('message_body');
    const matches = (node, sel) => { try { return node.matches(sel); } catch (_) { return false; } };
    const out = [];
    const msgItems = [];
    const labelsSeen = [], unreadable = [];
    let lastSender = '', curDay = '', lastTime = '';
    nodes.forEach((node) => {
      if (!node.matches || insideWingguy(node)) return;
      if (matches(node, rowSel)) {
        msgItems.push(node);
        const name = senderForItem(node); if (name) lastSender = name;
        const time = timeForItem(node); if (time) lastTime = time;
        const bodyEl = node.querySelector(bodySel);
        // blockText, not textContent: a line break must stay a word boundary (Craig Carolan, 2026-10-19).
        const text = cleanText(blockText(bodyEl));
        if (sighting) see({ k: 'r', s: name || '', t: time || '', x: text });
        if (text) out.push({ sender: lastSender || 'Unknown', text, day: curDay, time: lastTime });
        return;
      }
      // A day label: LinkedIn's heading element, or any LEAF whose text is a day label and that is
      // not inside a message body (a message that just says "Today" is a message, not a heading).
      const isHeading = matches(node, headSel);
      if (!isHeading && node.childElementCount !== 0) return;
      const t = cleanText(node.textContent);
      if (!t || t.length > 30) return;
      if (!isHeading && node.closest(bodySel)) return;
      if (sighting) {
        let inRow = false;
        try { const r = node.closest(rowSel); inRow = !!r && msgItems[msgItems.length - 1] === r; } catch (_) { /* not in a row */ }
        see({ k: 'l', x: t, h: isHeading, inRow });
      }
      const label = dayLabelOf(t);
      if (!label) { if (isHeading) unreadable.push(t); return; }
      if (label === curDay) return;
      labelsSeen.push(label);
      curDay = label;
      // A heading rendered INSIDE the row it belongs to comes after that row in document order, so
      // the row's message was pushed under the previous day - give it this one.
      const row = node.closest(rowSel);
      if (row && msgItems[msgItems.length - 1] === row && out.length) out[out.length - 1].day = label;
    });
    if (unreadable.length) console.warn('[Wingguy] day labels I could not read (dates may be inherited):', unreadable);
    console.log('[Wingguy] thread scrape:', {
      scopedTo: container ? (String(container.className || '').split(' ')[0] || 'container') : 'NONE→document',
      items: msgItems.length, firstSender: out[0] && out[0].sender, firstTime: out[0] && out[0].time,
      dayLabels: labelsSeen,
    });
    if (out.length && out.every((m) => m.sender === 'Unknown')) dumpSenderDiag(msgItems);
    return out;
  }

  // ---- dayLabels (pure; tested by tests/wingguy-extension-day-labels.test.js) ----
  // LinkedIn puts a day label above the first message of each day: "Today", "Yesterday", a weekday
  // name for the past week, "Oct 19", "Oct 19, 2025". The thread scrape used to recognise a label
  // only by LinkedIn's class names, and on 2026-11-04 the "Today" above Craig Carolan's reply was not
  // picked up, so his message and Guy's answer were saved under the previous label's date (19 Oct) -
  // a record that read as "nothing has happened for two weeks", and the inbox check told Guy the
  // reply had not arrived. Five other leads carried a borrowed date like that going back to July.
  // So a label is now recognised by WHAT IT SAYS, in any element, and handed to the server in the one
  // shape its parser gates on ("Today", "Monday", "Oct 19", "Oct 19, 2025"). A label the scrape
  // cannot read is logged, never silently inherited.
  const WG_MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const WG_WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const WG_MONTH_RE = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';
  function canonMonthDay(mon, day, year) {
    const mi = WG_MONTHS.indexOf(String(mon || '').toLowerCase().slice(0, 3));
    const d = Number(day);
    if (mi < 0 || !(d >= 1 && d <= 31)) return '';
    const name = WG_MONTHS[mi][0].toUpperCase() + WG_MONTHS[mi].slice(1);
    return `${name} ${d}${year ? `, ${year}` : ''}`;
  }
  // The canonical day label for a piece of text, or '' when the text is not a day label at all.
  function dayLabelOf(text) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t || t.length > 30) return '';
    const low = t.toLowerCase().replace(/\s*,\s*/g, ', ');
    if (low === 'today') return 'Today';
    if (low === 'yesterday') return 'Yesterday';
    const wd = WG_WEEKDAYS.indexOf(low);
    if (wd >= 0) return low[0].toUpperCase() + low.slice(1);
    let m = low.match(new RegExp(`^${WG_MONTH_RE} (\\d{1,2})(?:,? (\\d{4}))?$`));   // "Oct 19", "October 19, 2025"
    if (m) return canonMonthDay(m[1], m[2], m[3]);
    m = low.match(new RegExp(`^(\\d{1,2}) ${WG_MONTH_RE}(?:,? (\\d{4}))?$`));      // "19 Oct", "19 October 2025"
    if (m) return canonMonthDay(m[2], m[1], m[3]);
    return '';
  }
  // Days between a day label and `now` (0 = today). null when the label is missing or unreadable -
  // callers must treat null as "don't know", never as "fresh" or "stale". `now` is injectable.
  function dayLabelDaysAgo(rawLabel, now = new Date()) {
    const label = (dayLabelOf(rawLabel) || String(rawLabel || '').trim().replace(/\s+/g, ' ')).toLowerCase();
    if (!label) return null;
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const dayMs = 86400000;
    if (label === 'today') return 0;
    if (label === 'yesterday') return 1;
    const wd = WG_WEEKDAYS.indexOf(label);
    if (wd >= 0) {
      const back = (today.getDay() - wd + 7) % 7;
      return back === 0 ? 7 : back; // LinkedIn says "Today" for today, so a bare weekday is last week's
    }
    const m = label.match(/^([a-z]{3,9})\.? (\d{1,2})(?:,? (\d{4}))?$/);
    if (!m) return null;
    const month = WG_MONTHS.indexOf(m[1].slice(0, 3));
    if (month < 0) return null;
    let when = new Date(m[3] ? Number(m[3]) : today.getFullYear(), month, Number(m[2]));
    if (!m[3] && when > today) when = new Date(today.getFullYear() - 1, month, Number(m[2]));
    const days = Math.round((today - when) / dayMs);
    return days >= 0 ? days : null;
  }
  // A Send capture runs 1.8s after the human pressed Send, so the newest message in the thread is
  // the one just sent and its day is today whatever label the page did or did not show. When the
  // newest message was sent by the COACH and its label is missing or resolves to another day, stamp
  // it Today and return what the label said, so the caller can say so in the console. A newest
  // message from the LEAD is left alone - it may genuinely be older (the just-sent one has not
  // rendered yet), and a guess there would plant the very kind of wrong date this exists to stop.
  function stampNewestAsToday(thread, leadName, now = new Date()) {
    if (!Array.isArray(thread) || !thread.length) return null;
    const last = thread[thread.length - 1];
    if (dayLabelDaysAgo(last.day, now) === 0) return null;
    const sender = String(last.sender || '').toLowerCase();
    const leadFirst = String(leadName || '').trim().toLowerCase().split(/\s+/)[0];
    if (!sender || sender === 'unknown' || (leadFirst && leadFirst.length > 1 && sender.includes(leadFirst))) return null;
    const was = last.day || '';
    last.day = 'Today';
    return was || '(no label)';
  }
  // "Just sent" has to be PROVEN, not assumed. The save also runs when a thread is merely opened,
  // and Enter in the composer is a new line for anyone who sends by button - in both cases the
  // newest message can be months old. 0.3.38 stamped it Today regardless: Ashley Knowles opened a
  // thread whose last message was his own from 4 Feb, it was saved as "5 Nov 9:55 AM", and Wingguy
  // then refused to draft a reconnect because he had "messaged this morning" (5 Nov 2026). So the
  // newest message is fingerprinted when a send is detected, and the stamp is allowed only when
  // the newest message at save time is a different one. No baseline (an open) = never stamp.
  function threadNewestKey(thread) {
    const last = Array.isArray(thread) && thread.length ? thread[thread.length - 1] : null;
    if (!last) return '';
    return `${String(last.sender || '').trim().toLowerCase()}|${String(last.text || '').replace(/\s+/g, '')}`;
  }
  function newestIsNewSince(baseline, thread) {
    if (!baseline || typeof baseline.key !== 'string') return false;
    const now = threadNewestKey(thread);
    return !!now && now !== baseline.key;
  }
  // ---- end dayLabels ----

  // How many days since the LAST message in a scraped thread, read from the day label LinkedIn puts
  // above it. null when the label is missing or in a shape we don't recognise.
  const WG_QUIET_THREAD_DAYS = 14; // silent this long = a reconnect, and the reconnect opens on their latest post
  function threadQuietDays(thread, now = new Date()) {
    const last = Array.isArray(thread) && thread.length ? thread[thread.length - 1] : null;
    return last && last.day ? dayLabelDaysAgo(last.day, now) : null;
  }

  // Code-side routing (deterministic, no AI): it's a REPLY only when the PROSPECT has actually said
  // something. A thread that contains only Guy's own outbound (e.g. just the connection-request note)
  // is still a first-touch THANKS — otherwise we'd misread Guy's own note as "a conversation". The
  // human can override with the mode switch.
  function classifyMode(thread, prospectName) {
    if (!thread.length) return 'thanks';
    const pn = String(prospectName || '').toLowerCase().trim();
    const first = pn.split(/\s+/)[0];
    if (!first) return 'reply'; // can't identify the prospect → assume a conversation
    const prospectSpoke = thread.some((m) => {
      const s = String(m.sender || '').toLowerCase();
      return s.includes(first) || (pn && s.includes(pn));
    });
    return prospectSpoke ? 'reply' : 'thanks';
  }

  // ---- the LinkedIn message composer (insert target) ------------------------
  function isVisible(el) {
    return !!(el && (el.offsetParent !== null || el.getClientRects().length));
  }

  // AI-Blaze-style insert: don't hunt for the box — insert wherever the user's CURSOR is. We track the
  // last editable they focused (works across open shadow roots), and the Insert button is set not to
  // steal focus, so the message box stays focused when they click it.
  let lastFocusedEditable = null;
  function insideWingguy(el) { return !!(el && el.closest && el.closest('#wingguy-overlay')); }
  function isEditableEl(el) {
    if (!el) return false;
    const tag = el.tagName;
    return tag === 'TEXTAREA' || tag === 'INPUT' || el.isContentEditable === true ||
      (el.getAttribute && el.getAttribute('role') === 'textbox');
  }
  // The real focused element, descending into open shadow roots (activeElement only gives the host).
  function deepActiveElement() {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }
  function trackFocus() {
    const el = deepActiveElement();
    if (isEditableEl(el) && !insideWingguy(el)) lastFocusedEditable = el;
  }
  function resolveInsertTarget() {
    const active = deepActiveElement();
    if (isEditableEl(active) && !insideWingguy(active)) return active;
    if (lastFocusedEditable && isEditableEl(lastFocusedEditable) && !insideWingguy(lastFocusedEditable)) {
      return lastFocusedEditable;
    }
    return findComposer(); // last resort (older surfaces where we can still locate it)
  }

  // Deep query that pierces OPEN shadow roots (LinkedIn's newer messaging build hides the composer in
  // a shadow root, where a plain document.querySelectorAll can't see it). Closed shadow roots remain
  // unreachable by any extension — those fall back to Copy.
  function deepQueryAll(selector, root = document) {
    const out = [];
    const visit = (node) => {
      let matches = [];
      try { matches = node.querySelectorAll ? Array.from(node.querySelectorAll(selector)) : []; } catch (_) {}
      for (const m of matches) out.push(m);
      let all = [];
      try { all = node.querySelectorAll ? Array.from(node.querySelectorAll('*')) : []; } catch (_) {}
      for (const el of all) { if (el.shadowRoot) visit(el.shadowRoot); }
    };
    visit(root);
    return out;
  }

  // All editable candidates (light DOM + open shadow roots), visible, excluding our own overlay.
  function editableCandidates() {
    return deepQueryAll('[contenteditable]:not([contenteditable="false"]), textarea, [role="textbox"]')
      .filter((el) => isVisible(el) && !el.closest('#wingguy-overlay'));
  }
  function describeEl(el) {
    return {
      tag: el.tagName, contenteditable: el.getAttribute('contenteditable'),
      role: el.getAttribute('role'), ariaLabel: el.getAttribute('aria-label'),
      placeholder: el.getAttribute('placeholder'), cls: String(el.className || '').slice(0, 100),
    };
  }
  // Only ever target the MESSAGE area — matching a stray page field caused a silent wrong insert.
  function isMessageEditable(el) {
    const al = (el.getAttribute('aria-label') || '').toLowerCase();
    const ph = (el.getAttribute('placeholder') || '').toLowerCase();
    return !!el.closest(selStr('message_surface'))
      || /message/.test(al) || /message/.test(ph);
  }
  function isMessageEditableSafe(el) {
    try { return isMessageEditable(el); } catch (_) { return false; }
  }
  function findComposer() {
    const all = editableCandidates();
    const scoped = all.filter(isMessageEditable);
    const chosen = scoped[scoped.length - 1] || null;  // most-recently-opened thread
    console.log('[Wingguy] composer search:', { totalEditable: all.length, inMessageArea: scoped.length, chosen: chosen ? describeEl(chosen) : null });
    return chosen;
  }

  // A collapsed "Write a message…" affordance (button/div) that, when clicked, mounts the real editable.
  function findComposeTrigger() {
    const cands = deepQueryAll('[aria-label], [placeholder]')
      .filter((el) => isVisible(el) && !el.closest('#wingguy-overlay'));
    for (const el of cands) {
      const t = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').toLowerCase();
      if (/write a message|message…|message\.\.\./.test(t)) return el;
    }
    return null;
  }

  // Human-friendly diagnostic (copied to clipboard from the panel), now shadow-DOM aware.
  function collectEditables() {
    const els = deepQueryAll('[contenteditable], textarea, input, [role="textbox"]');
    let shadowHosts = 0;
    try { shadowHosts = deepQueryAll('*').filter((e) => e.shadowRoot).length; } catch (_) {}
    return {
      shadowHosts,
      trigger: (() => { const t = findComposeTrigger(); return t ? describeEl(t) : null; })(),
      editables: els.slice(0, 60).map((el) => ({
        tag: el.tagName,
        contenteditable: el.getAttribute('contenteditable'),
        role: el.getAttribute('role'),
        ariaLabel: el.getAttribute('aria-label'),
        placeholder: el.getAttribute('placeholder'),
        cls: String(el.className || '').slice(0, 140),
        visible: isVisible(el),
        inMessageArea: isMessageEditableSafe(el),
      })),
    };
  }
  function buildDiagnosticText() {
    return 'WINGGUY DIAGNOSTIC\n' + JSON.stringify({ path: topLocation().pathname, framed: window !== window.top, ...collectEditables() }, null, 2);
  }
  function logEditableDiagnostics() {
    try { console.log('[Wingguy] composer diagnostic:', collectEditables()); } catch (_) {}
  }

  // House style, at the very last gate (2026-09-16). The server strips em/en dashes from every model
  // response now (utils/houseDashes.js, applied in config/anthropicClient.js), so this should never
  // find one. It runs anyway because THIS is the last point anything is a LinkedIn message rather
  // than a draft: it also covers a panel running against an older server, and a dash pasted or typed
  // into the box by hand. Costs one scan of a short string. Keep in step with utils/houseDashes.js.
  function houseDashes(s) {
    return String(s || '').replace(/\s*[–—]\s*/g, ' - ');
  }

  // Insert at the user's CURSOR (AI-Blaze style): target the focused editable (the box they clicked
  // into / typed the trigger in), and use the browser's native input pipeline so LinkedIn's editor
  // observes it and keeps the line breaks. The Insert button is set not to steal focus, so the message
  // box stays focused when clicked.
  async function insertIntoComposer(text) {
    const normalized = houseDashes(String(text).replace(/\r\n/g, '\n').trim());
    let target = resolveInsertTarget();
    if (!target) { logEditableDiagnostics(); return { ok: false, reason: 'no-focus' }; }

    target.focus();
    const tag = target.tagName;

    // <textarea>/<input>: insert at the caret via setRangeText (React observes the input event).
    if (tag === 'TEXTAREA' || tag === 'INPUT') {
      try {
        const s = target.selectionStart != null ? target.selectionStart : target.value.length;
        const e = target.selectionEnd != null ? target.selectionEnd : s;
        target.setRangeText(normalized, s, e, 'end');
      } catch (_) {
        const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(target, normalized);
      }
      target.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: true };
    }

    // contenteditable: insert at the caret (no select-all — like AI Blaze replacing its trigger).
    let inserted = false;
    try { inserted = document.execCommand('insertText', false, normalized); } catch (_) {}
    if (inserted) {
      // Native insert succeeded — trust it. A strict re-read gives false negatives in LinkedIn's
      // shadow/React editor (the text is visibly there even when innerText reads stale/elsewhere).
      target.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: normalized }));
      return { ok: true };
    }
    // Fallback only if the native insert was rejected: write paragraphs, then verify THAT path.
    try {
      const html = normalized.split('\n').map((l) => `<p>${l ? escapeHtml(l) : '<br>'}</p>`).join('');
      target.innerHTML = html;
    } catch (_) {}
    target.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: normalized }));
    const after = (target.value != null ? target.value : target.innerText) || '';
    if (normalized.slice(0, 15) && !after.includes(normalized.slice(0, 15))) {
      console.log('[Wingguy] insert did not take. Target was:', describeEl(target));
      logEditableDiagnostics();
      return { ok: false, reason: 'verify-failed' };
    }
    return { ok: true };
  }

  // Copy the draft to the clipboard as BOTH plain text and HTML (one <div> per line). Pasting the
  // HTML flavour into LinkedIn's composer preserves the line breaks that a plain-text paste flattens.
  async function copyDraft(text) {
    const normalized = houseDashes(String(text).replace(/\r\n/g, '\n').trim());
    const html = normalized.split('\n')
      .map((l) => (l.trim() ? `<div>${escapeHtml(l)}</div>` : '<div><br></div>'))
      .join('');
    try {
      if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
        await navigator.clipboard.write([new ClipboardItem({
          'text/plain': new Blob([normalized], { type: 'text/plain' }),
          'text/html': new Blob([html], { type: 'text/html' }),
        })]);
        return true;
      }
    } catch (_) { /* fall through to plain text */ }
    try { await navigator.clipboard.writeText(normalized); return true; } catch (_) { return false; }
  }

  // ---- typed trigger (/wg etc.) from inside the composer --------------------
  // Match a trigger at the very end of the box's text (they just typed it). Longest first.
  function matchedTrigger(text) {
    const tail = String(text || '').slice(-12).toLowerCase();
    for (const tr of TRIGGERS) {
      if (tail.endsWith(tr)) return tr;
    }
    return null;
  }
  // Remove the trigger token the user typed, so it doesn't linger in the message box.
  function stripTrigger(target, n) {
    try {
      if (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT') {
        const end = target.selectionStart != null ? target.selectionStart : (target.value || '').length;
        const start = Math.max(0, end - n);
        target.setRangeText('', start, end, 'end');
        target.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        target.focus();
        for (let i = 0; i < n; i++) document.execCommand('delete', false);
        target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
      }
    } catch (_) { /* non-fatal — worst case the trigger text stays; user can clear it */ }
  }
  // Rolling buffer of the last printable keys typed anywhere on the page. The primary trigger path
  // reads the composer's own text — but some LinkedIn builds hide the composer where no extension can
  // read it (closed shadow root: activeElement stops at the host). Document-level keydown still
  // reports e.key regardless, so the buffer lets /wg work even when the box itself is unreadable.
  // This was one of the "typing /wg silently does nothing until I refresh" causes (2026-07-15).
  let keyBuf = '';
  function onKeydownBuffer(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Backspace') { keyBuf = keyBuf.slice(0, -1); return; }
    if (e.key === 'Enter' || e.key === 'Escape') { keyBuf = ''; return; }
    if (e.key.length === 1) keyBuf = (keyBuf + e.key).slice(-12);
  }
  function onComposerKeyup() {
    if (document.getElementById(OVERLAY_ID)) return;          // already open
    const target = deepActiveElement();
    if (insideWingguy(target)) return;
    if (isEditableEl(target)) {
      const text = (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT')
        ? (target.value || '') : (target.textContent || '');
      const tr = matchedTrigger(text);
      if (!tr) return;
      // The user typed the trigger DELIBERATELY — honor it in ANY editable on LinkedIn. The old
      // message-surface gate (must look like a .msg-* composer / be on /messaging/ / have a
      // detectable open thread) silently ate /wg whenever LinkedIn's A/B-served markup wasn't
      // recognised — the "sometimes it just doesn't work until I refresh" reports (2026-07-15).
      // Surface detection still governs WHERE Insert lands, just not whether the panel opens.
      console.log('[Wingguy] trigger typed:', tr);
      stripTrigger(target, tr.length);
      lastFocusedEditable = target;                            // remember the box for the insert
      keyBuf = '';
      openPanel();
      return;
    }
    // FALLBACK: something focused that we can't read (closed shadow root — the composer's keystrokes
    // still bubble out with the host as target). If the recent keystrokes end in a trigger, honor it.
    if (!target || target === document.body || target === document.documentElement) return;
    const tr = matchedTrigger(keyBuf);
    if (!tr) return;
    console.log('[Wingguy] trigger via keystroke-buffer fallback (composer unreadable — likely closed shadow root):', tr);
    keyBuf = '';
    // Best-effort strip: execCommand routes to the browser's internally-focused editable, which can
    // reach inside a closed root when our DOM access can't. Worst case the trigger text stays.
    try { for (let i = 0; i < tr.length; i++) document.execCommand('delete', false); } catch (_) {}
    openPanel();
  }

  // ---- background bridge ----------------------------------------------------
  // Every message carries the name on this LinkedIn page (_viewer). The worker checks it against
  // who Wingguy is signed in as before anything is read or written as the client (0.3.29).
  function bg(message) {
    return new Promise((resolve, reject) => {
      let viewer = '';
      try { viewer = selfNavName(); } catch (_) { viewer = ''; }
      chrome.runtime.sendMessage({ ...message, _viewer: viewer }, (resp) => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        if (!resp) return reject(new Error('No response from background.'));
        if (resp.success === false) {
          const err = new Error(resp.error || 'Request failed.');
          if (resp.identityMismatch) err.identityMismatch = true;
          return reject(err);
        }
        resolve(resp.data !== undefined ? resp.data : resp);
      });
    });
  }

  // ---- learn-from-my-edit: remember the AI's draft so a send can be paired with it ----------
  // Set by the panel's Insert/Copy buttons with the AI's ORIGINAL draft (panel edits are the
  // human's edits too, so we stash what the model produced, not the possibly-edited textarea).
  // Read + cleared by the on-Send capture, which posts {generated, sent} to /api/wingguy/edit-pair.
  // The backend drops unchanged pairs, so stashing on every insert is harmless; review happens
  // later in Claude chat ("review my edits"), never here.
  let pendingGeneratedDraft = null; // { text, profileUrl, name, at }
  const EDIT_PAIR_MAX_AGE_MS = 15 * 60 * 1000; // an insert older than this can't claim a send
  function stashGeneratedDraft(text, profile) {
    const t = String(text || '').trim();
    if (!t) return;
    pendingGeneratedDraft = {
      text: t,
      profileUrl: (profile && profile.profileUrl) || '',
      name: (profile && profile.name) || '',
      at: Date.now(),
    };
  }
  function slugOfInUrl(u) { return ((String(u || '').match(/\/in\/([^/?#]+)/) || [])[1] || '').toLowerCase(); }

  // ---- on-Send → Portal capture (the background half) -----------------------
  // When the human clicks LinkedIn's Send (iron rule: never headless), snapshot the WHOLE thread and
  // full-replace it onto the lead's Portal record. Reuses the legacy "Save to Portal" path exactly:
  //   scrape thread → format as LinkedIn-style raw text → LOOKUP_LEAD by profile URL → QUICK_UPDATE
  //   { section:'linkedin' } (the backend parseConversation() parses it and REPLACES the linkedin
  //   section of the Notes field — there's no dedicated conversation field). Kills the manual copy.

  // Mirror the legacy formatConversationForApi shape so the server-side parser handles it identically.
  // (We don't carry per-message timestamps yet, so emit a neutral time — the parser tolerates it and
  // message order is preserved from the DOM. Timestamp fidelity is a later refinement.)
  // `leadName` lets the newest-message backstop tell the coach's just-sent message from the lead's.
  function formatThreadForApi(thread, opts = {}) {
    // Backstop (dayLabels block): the message just sent is today's, whatever the page said - but
    // only when a send really added a message (opts.sentSince), never on an open or a bare Enter.
    const was = newestIsNewSince(opts.sentSince, thread) ? stampNewestAsToday(thread, opts.leadName) : null;
    if (was) console.warn(`[Wingguy] the day label on the newest message read as "${was}" - stamped Today, since it was just sent. LinkedIn's day labels may have changed shape; check the record's dates.`);
    const out = [];
    let lastDay = '';
    for (const m of thread) {
      const sender = (m.sender || 'Unknown').trim();
      const time = (m.time && /\d{1,2}:\d{2}/.test(m.time)) ? m.time : '12:00 PM';
      // Day header → real dates on the record, in the one shape the server's parser reads. A label it
      // cannot read is left out (the scrape has already logged it) rather than glued into the text.
      const day = dayLabelOf(m.day);
      if (day && day !== lastDay) { out.push(day); lastDay = day; }
      out.push(`${sender} sent the following message at ${time}`);
      out.push(`${sender}   ${time}`);
      out.push(m.text || '');
      out.push('');
    }
    return out.join('\n');
  }

  // Contact details the lead PROFFERS in the thread ("hit me up dw@... 0447 693 465") belong on the
  // record, not just buried in Notes — Deon's mobile never made it to the Portal (2026-07-28). Guy's
  // rule: a self-given detail WINS over what's stored (the server folds a displaced primary email
  // into {Alt Emails}, so nothing is lost; a mistyped mobile is the lead's to correct). Only the
  // LEAD's messages are scanned — the coach's own signature must never become the lead's contact
  // info. Thread runs oldest→newest, so a later self-correction overrides an earlier mention.
  // ---- profferedContact (pure; tested by tests/wingguy-extension-message-linebreaks.test.js) ----
  function trimRunOnEmail(addr) {
    const s = String(addr || '').trim();
    const at = s.lastIndexOf('@');
    if (at < 1) return s;
    let domain = s.slice(at + 1);
    const dotted = domain.match(/^(.+\.[A-Za-z]{2,})\.[A-Z][a-z]+$/);
    if (dotted) domain = dotted[1];
    else domain = domain.replace(/(\.[a-z]{2,})[A-Z][A-Za-z]*$/, '$1');
    return `${s.slice(0, at)}@${domain}`;
  }
  function extractProfferedContact(thread, leadFirst, leadLast) {
    let email = '';
    let phone = '';
    for (const m of thread) {
      const sender = String(m.sender || '').toLowerCase().trim();
      const isLead = sender &&
        ((leadFirst && sender.includes(leadFirst)) || (leadLast && leadLast.length > 2 && sender.includes(leadLast)));
      if (!isLead) continue;
      // Strip URLs first — profile links carry 9-digit slugs that would read as phone numbers.
      const text = String(m.text || '').replace(/(?:https?:\/\/|www\.)\S+/gi, ' ');
      const emails = text.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi);
      // Flattened text glues the next sentence on ("gmail.comLooking", "gmail.com.Looking") - cut it,
      // or the address bounces (Ayaan, 2026-10-12). Mirrors utils/runOnEmail.js on the server.
      if (emails && emails.length) email = trimRunOnEmail(emails[emails.length - 1]);
      for (const c of (text.match(/[+(]?\d[\d ()-]{6,}\d/g) || [])) {
        const cand = c.trim();
        const digits = cand.replace(/\D/g, '');
        // 9–15 digits kills dates/years; the +/0/(-or-separators shape kills bare IDs and slugs.
        if (digits.length >= 9 && digits.length <= 15 && (/^[+0(]/.test(cand) || /[ ()-]/.test(cand))) phone = cand;
      }
    }
    return { email, phone };
  }
  // ---- end profferedContact ----
  // Which proffered details actually differ from what's stored (skip no-op churn on every capture).
  function profferedExtras(thread, leadFirst, leadLast, storedEmail, storedPhone) {
    const digitsOf = (s) => String(s || '').replace(/\D/g, '');
    const p = extractProfferedContact(thread, leadFirst, leadLast);
    const extras = {};
    if (p.email && p.email.toLowerCase() !== String(storedEmail || '').trim().toLowerCase()) extras.email = p.email;
    if (p.phone && digitsOf(p.phone) !== digitsOf(storedPhone)) extras.phone = p.phone;
    return extras;
  }
  const extrasNote = (extras) => {
    const got = [extras.email && 'email', extras.phone && 'mobile'].filter(Boolean).join(' + ');
    return got ? ` (grabbed their ${got})` : '';
  };

  let captureTimer = null;
  // The element the latest send came from (send button / composer). The capture pins to ITS conversation
  // — by capture time LinkedIn has often re-rendered the composer (detaching lastFocusedEditable), and
  // the old attached-box gate then fell back to the PAGE URL, attributing a bubble's thread to the
  // profile behind it → the wrong-person guard refused the save (Jason, 2026-07-06). Reset on every
  // schedule (null when unknown) so a stale anchor can't pin a later capture to the wrong conversation.
  let lastSendAnchor = null;
  // WHO the latest send was to, read at the moment of sending. If the send's own box is gone by capture
  // time, the capture may only fall back to a conversation with this same person — never to whatever
  // else is open. A bubble that popped up from someone else (Dan) was being captured in place of the
  // thread just sent to (Peter), and the rescue card then talked about the wrong person (Guy, 2026-10-06).
  let lastSendWho = null;
  // The newest message as it stood when the first send of this burst was detected (null = no send
  // seen, e.g. the capture was scheduled by opening the thread). captureBaseline is the copy the
  // running capture uses. See newestIsNewSince.
  let sendBaseline = null;
  let captureBaseline = null;
  // Has the server asked this client for sightings? It says so in the version check and in every
  // save's reply; until it has, nothing extra is built or sent.
  let seeWanted = null;
  function wantsSighting() {
    try { return seeWanted === true || (seeWanted === null && !!(extStatus && extStatus.seen === true)); } catch (_) { return false; }
  }
  function scheduleCapture(anchorEl, wasSend) {
    // Ask "how is my version?" now (cached for 30 minutes) so the answer is in by capture time.
    try { refreshExtStatus().catch(() => {}); } catch (_) { /* optional */ }
    if (wasSend && !sendBaseline) {
      try { sendBaseline = { key: threadNewestKey(scrapeOpenThread(anchorEl && anchorEl.isConnected ? anchorEl : undefined)) }; }
      catch (e) { console.log('[Wingguy] could not fingerprint the thread before the send (non-fatal):', e.message); }
    }
    lastSendAnchor = anchorEl || null;
    lastSendWho = null;
    try {
      const sendConvo = (anchorEl && anchorEl.isConnected && closestConversationContainer(anchorEl)) || activeThreadContainer();
      if (sendConvo) {
        const h = scrapeMessagingHeader(sendConvo);
        if (h && (slugOfInUrl(h.profileUrl) || h.name)) lastSendWho = { slug: slugOfInUrl(h.profileUrl), name: String(h.name || '').trim() };
      }
    } catch (e) { console.log('[Wingguy] could not read who the send was to (non-fatal):', e.message); }
    // TRAILING debounce: fire once ~1.8s after the LAST send in a burst. Sending a message often fires
    // several sends in a row (emoji reactions + a text message; button-click + Enter both fire) — a
    // leading debounce would snapshot after the FIRST and miss the final message. Resetting the timer on
    // each send means we snapshot once the burst has settled and the last message has rendered.
    if (captureTimer) clearTimeout(captureTimer);
    captureTimer = setTimeout(() => {
      captureTimer = null;
      captureBaseline = sendBaseline; sendBaseline = null;
      captureConversationToPortal();
    }, 1800);
  }

  async function captureConversationToPortal() {
    // Hoisted so the catch block can still hand whatever WAS captured to the rescue card —
    // a refusal must never throw the conversation away (Deon, 2026-07-28).
    let thread = [];
    let hdr = { profileUrl: '', name: '' };
    // The server has paused this version from saving (a known fault) - save nothing, say so once.
    // The server refuses the save as well; this just spares the round trip and the rescue card.
    if (extStatus && extStatus.paused) { notePausedSave(extStatus.toast); return; }
    try {
      // We need the person's /in/ URL to look the lead up. Pin the capture to the conversation the SEND
      // came from — never trust the page URL while any thread is open. The old gate asked "is the
      // remembered composer still attached?", but LinkedIn re-renders the composer after a send, so by
      // capture time (1.8s debounce) it was often detached and the capture fell back to the page URL —
      // on a bubble over someone else's profile that attributed the thread to the profile BEHIND it and
      // the wrong-person guard below (correctly) refused the save (Jason, 2026-07-06). Resolution order:
      // the send's own element (exact) → the live focused box → ANY open conversation container (a send
      // can only come from a composer, so if one exists the send happened in a thread) → page URL only
      // when there's genuinely no thread on the page.
      // When we know who the send was to, every fallback below must be a thread with THAT person.
      const sameAsSent = (c) => {
        if (!c || !lastSendWho) return !!c;
        const h = scrapeMessagingHeader(c);
        const slug = slugOfInUrl(h && h.profileUrl);
        if (lastSendWho.slug && slug) return slug === lastSendWho.slug;
        return !!lastSendWho.name && String((h && h.name) || '').trim().toLowerCase() === lastSendWho.name.toLowerCase();
      };
      const findConvo = () => {
        const exact = lastSendAnchor && lastSendAnchor.isConnected && closestConversationContainer(lastSendAnchor);
        if (exact) return exact;
        const candidates = [activeThreadContainer(), ...document.querySelectorAll(CONVO_SELECTORS()), newUiConvoFromDocument()];
        return candidates.find((c) => c && sameAsSent(c)) || null;
      };
      let convo = findConvo();
      if (!convo && lastSendWho) {
        // The thread just sent to has closed, and the only conversations still open are other people's.
        const who = lastSendWho.name || 'that person';
        console.log(`[Wingguy] capture skipped — the conversation with ${who} closed before it could be read`);
        showCaptureToast(`Couldn't save your conversation with ${who} - it closed before Wingguy could read it. Reopen it and Wingguy will save it next time you send.`);
        return;
      }
      hdr = convo ? scrapeMessagingHeader(convo) : { profileUrl: location_origin_path(), name: '' };
      let profileUrl = hdr.profileUrl;
      // The header can be mid-render right after a send — one quick retry before giving up.
      if ((!profileUrl || !/\/in\//.test(profileUrl)) && convo) {
        await sleep(800);
        convo = findConvo() || convo;
        hdr = scrapeMessagingHeader(convo);
        profileUrl = hdr.profileUrl;
      }
      // Read the thread from the SAME container the header came from, so identity and content can never
      // disagree (a container element is its own closestConversationContainer match). Scraped BEFORE the
      // identity gates below so a refusal can still offer the captured text through the rescue card.
      if (convo) await expandThreadSeeMore(convo); // read full text, never a collapsed bubble
      // When the server has asked for it, this one scrape also notes what it saw (sighting block).
      let saw = null;
      try {
        sighting = wantsSighting() ? newSighting() : null;
        thread = convo ? scrapeOpenThread(convo) : [];
      } finally { saw = sighting; sighting = null; }
      if (!thread.length) {
        console.log('[Wingguy] capture skipped — no thread read');
        showCaptureRescue({
          reason: "Couldn't read the conversation from the page, so there's nothing to save. Reopen the conversation and resend.",
        });
        return;
      }
      // Never auto-save a thread we couldn't isolate to one conversation — that's how Vera+Doug got
      // mixed. The rescue card may still offer it, because the human reads the preview before saving.
      if (!lastScrapeScoped) {
        console.log('[Wingguy] capture skipped — could not isolate a single conversation');
        showCaptureRescue({
          reason: "Couldn't isolate this to one conversation, so nothing was saved automatically.",
          caution: 'The preview may mix messages from more than one thread — read it before saving.',
          thread,
          prefillName: hdr.name,
        });
        return;
      }
      if (!profileUrl || !/\/in\//.test(profileUrl)) {
        console.log('[Wingguy] capture needs help — no /in/ profile URL for this thread');
        showCaptureRescue({
          reason: "Couldn't read whose thread this is, so it wasn't saved automatically.",
          thread,
          prefillName: hdr.name,
        });
        return;
      }
      // LinkedIn's internal member-id URL (/in/ACoA...) won't match the vanity URL stored in Airtable —
      // resolve it in-page by reading the profile's vanityName (LinkedIn does NOT redirect the ACoA form).
      if (/\/in\/ACoA/i.test(profileUrl)) {
        const real = await resolveAcoaToVanity(profileUrl);
        if (real && !/\/in\/ACoA/i.test(real)) { console.log('[Wingguy] resolved internal URL →', real); profileUrl = real; }
        else console.log('[Wingguy] could not resolve internal URL to a vanity slug:', profileUrl);
      }
      // SELF-TEST ALARM — if the URL is STILL the internal /in/ACoA form here, the un-scramble step
      // (resolveAcoaToVanity) failed. That is the ONE miss that means the resolver itself broke — as
      // opposed to the person simply not being in the Portal. An ACoA can never match a vanity URL, so
      // stop now and shout DISTINCTLY, so this regression can never again hide as a generic "no matching
      // lead" miss (it's how the original bug went unnoticed for so long). See journal 2026-07-01.
      if (/\/in\/ACoA/i.test(profileUrl)) {
        console.error('[Wingguy] ⚠ UN-SCRAMBLE FAILED — link is still the internal /in/ACoA form:', profileUrl,
          '— resolveAcoaToVanity() may be broken (LinkedIn page shape changed?).');
        showCaptureRescue({
          reason: 'Couldn\'t un-scramble this person\'s LinkedIn link, so it wasn\'t saved automatically. Flag this: "un-scramble broke" (the resolve step may have broken, not just a missing lead).',
          thread,
          prefillName: hdr.name,
        });
        return;
      }

      // Did a send really add a message? Told to the server with every save (0.3.40), so it never
      // has to take "this was just sent" on trust again.
      const sendProven = newestIsNewSince(captureBaseline, thread);
      const content = formatThreadForApi(thread, { leadName: hdr.name, sentSince: captureBaseline });
      // What the scrape saw, for the server's own reading (undefined unless the server asked).
      const seen = buildSeen(saw, { name: hdr.name, profileUrl, sendProven });

      const lookup = await bg({ type: 'LOOKUP_LEAD', linkedinUrl: profileUrl });
      const leads = (lookup && lookup.leads) || [];
      if (!leads.length) {
        console.log('[Wingguy] capture: no matching lead in portal for', profileUrl);
        showCaptureRescue({
          reason: `No lead in your Portal matched ${profileUrl.replace('https://www.linkedin.com', '')}, so it wasn't saved automatically. If they ARE in your Portal, their record probably stores a different LinkedIn URL — find them below and the save fixes itself. If they're new, add them below.`,
          thread,
          prefillName: hdr.name,
          // Nothing in the Portal claims this URL — safe to stamp it on a brand-new record, which
          // is what makes the NEXT capture from this conversation save itself.
          newUrl: profileUrl,
        });
        return;
      }
      const lead = leads[0];
      const who = `${lead.firstName || ''} ${lead.lastName || ''}`.trim() || 'that lead';

      // SAFETY — never write one lead's conversation onto another's record (the James-chat-on-Neville's-
      // record bug). The lead we matched (by URL) MUST appear as a participant in this thread. If the
      // thread's senders are readable and the lead isn't among them, refuse and say so — a visible
      // "didn't save, mismatch" is always safer than silently corrupting a record.
      const leadFirst = String(lead.firstName || '').trim().toLowerCase();
      const leadLast = String(lead.lastName || '').trim().toLowerCase();
      const knownSenders = [...new Set(thread.map((m) => String(m.sender || '').toLowerCase().trim()))]
        .filter((s) => s && s !== 'unknown');
      const nameMatches = (hay) => !!hay && ((leadFirst && hay.includes(leadFirst)) || (leadLast.length > 2 && hay.includes(leadLast)));
      // A lead counts as a participant if they've SENT a message OR they're the person the thread is WITH
      // (the header name). A freshly-connected lead who hasn't replied yet is never a "sender", so the
      // sender-only check wrongly blocked EVERY first-contact save (Alexis/Bruce, 2026-07-01). The header
      // name is who we just matched by URL, so it confirms identity without weakening the wrong-person
      // guard — a URL that matched someone NOT named in the header or the senders is still refused.
      const headerName = String((hdr && hdr.name) || '').toLowerCase();
      const leadInThread = knownSenders.some(nameMatches) || nameMatches(headerName);
      if (knownSenders.length && !leadInThread) {
        console.log(`[Wingguy] capture BLOCKED — "${who}" (matched by URL) is not a participant in this thread. Senders: [${knownSenders.join(', ')}]`);
        showCaptureRescue({
          reason: `This conversation doesn't look like it's with ${who} (the lead the URL matched), so nothing was written — that mismatch is how one person's chat once ended up on another's record.`,
          caution: 'Check the preview, then pick the person this conversation is actually with.',
          thread,
          prefillName: hdr.name,
        });
        return;
      }

      const extras = profferedExtras(thread, leadFirst, leadLast, lead.email, lead.phone);
      if (extras.email || extras.phone) console.log('[Wingguy] lead proffered contact details →', extras);
      const qres = await bg({ type: 'QUICK_UPDATE', leadId: lead.id, content, section: 'linkedin', sendProven, seen, ...extras });
      // The server says with every save whether it wants sightings from this client.
      if (qres && typeof qres.wantSeen === 'boolean') seeWanted = qres.wantSeen;
      // The server paused this version between the panel opening and this save: nothing was saved.
      if (qres && qres.paused) {
        extStatus = { ...(extStatus || {}), ok: true, paused: true, toast: qres.message }; extStatusAt = Date.now();
        notePausedSave(qres.message);
        return;
      }
      console.log(`[Wingguy] captured ${thread.length} messages to ${who}`);
      dismissCaptureRescue(); // a stale card from an earlier miss must not outlive a clean save
      // An auto-cease is never silent: the server just decided this send was the warm-then-quiet
      // reconnect goodbye, so the human is told in the same breath as the save.
      const ceaseNote = qres && qres.autoCeased ? ' — follow-ups ceased (door open: their reply resurfaces them)' : '';
      // The server refused an address with text glued to its front ("iscraig.carolan@", Craig Carolan
      // 2026-10-19): say so in the same breath, with the likely fix, so the human checks it now.
      const ef = qres && qres.emailFlag;
      const flagNote = ef ? ` — ⚠ email NOT saved: "${ef.given}" looks like "${ef.prefix}" is stuck to the front (probably ${ef.suggested}) - check it with them` : '';
      showCaptureToast(`✓ Saved ${thread.length} messages to ${who}${ef ? '' : extrasNote(extras)}${ceaseNote}${flagNote}`);

      // GROUP thread: the conversation belongs to EVERY participant on file, not just the one we're
      // replying to (an introduction is Ann's story as much as Dimitri's, 2026-09-02). Save it onto
      // each other participant's record too; anyone not in the Portal is named, never guessed.
      if (hdr && hdr.group && Array.isArray(hdr.group.participants)) {
        const primarySlug = slugOfInUrl(profileUrl);
        const others = await resolveParticipantUrls(hdr.group.participants.filter((p) =>
          p.name !== (hdr.name || '') && p.profileUrl && /\/in\//.test(p.profileUrl)));
        const savedTo = [], missing = [];
        for (const p of others) {
          try {
            if (/\/in\/ACoA/i.test(p.profileUrl) || slugOfInUrl(p.profileUrl) === primarySlug) { missing.push(p.name); continue; }
            const lk = await bg({ type: 'LOOKUP_LEAD', linkedinUrl: p.profileUrl });
            const l = ((lk && lk.leads) || [])[0];
            if (!l) { missing.push(p.name); continue; }
            await bg({ type: 'QUICK_UPDATE', leadId: l.id, content, section: 'linkedin', sendProven });
            savedTo.push(`${l.firstName || ''} ${l.lastName || ''}`.trim() || p.name);
          } catch (e) { console.log('[Wingguy] group save failed for', p.name, e.message); missing.push(p.name); }
        }
        console.log('[Wingguy] group thread also saved to:', savedTo, '| not in Portal:', missing);
        if (savedTo.length || missing.length) {
          showCaptureToast(`✓ Group thread — also saved to ${savedTo.join(', ') || 'nobody else'}${missing.length ? ` · not in your Portal: ${missing.join(', ')}` : ''}`);
        }
      }

      // Learn-from-my-edit: if this send follows a Wingguy insert, pair the AI's draft with the
      // message that actually went out (the newest message in the thread, if it's ours). Fire-and-
      // forget — a pairing failure never touches the capture above. The backend drops unchanged
      // pairs; the discussion happens later in Claude chat ("review my edits").
      try {
        const stash = pendingGeneratedDraft;
        if (stash && Date.now() - stash.at > EDIT_PAIR_MAX_AGE_MS) {
          pendingGeneratedDraft = null; // stale — never pair an old draft with a new send
        } else if (stash) {
          const stashSlug = slugOfInUrl(stash.profileUrl);
          const hereSlug = slugOfInUrl(profileUrl);
          const last = thread[thread.length - 1];
          const lastSender = String((last && last.sender) || '').toLowerCase();
          if (stashSlug && hereSlug && stashSlug !== hereSlug) {
            // Draft was inserted in a DIFFERENT conversation — keep the stash; its own send may
            // still be coming.
            console.log('[Wingguy] edit-pair skipped — draft belongs to another conversation');
          } else if (!last || !String(last.text || '').trim() || nameMatches(lastSender)) {
            console.log('[Wingguy] edit-pair skipped — newest thread message is not ours');
          } else {
            pendingGeneratedDraft = null; // one pair per insert
            bg({ type: 'WG_EDIT_PAIR', payload: { generated: stash.text, sent: last.text, leadName: who, leadUrl: profileUrl, surface: 'linkedin' } })
              .then((r) => console.log('[Wingguy] edit-pair:', r && r.stored ? `stored #${r.id}` : `not stored (${(r && r.reason) || 'no diff'})`))
              .catch((e) => console.log('[Wingguy] edit-pair failed (non-fatal):', e.message));
          }
        }
      } catch (e) { console.log('[Wingguy] edit-pair error (non-fatal):', e.message); }
    } catch (e) {
      console.log('[Wingguy] capture failed:', e.message);
      // Wingguy is signed in as somebody else: this conversation belongs in nobody's Portal but the
      // person on LinkedIn, so no rescue card - offering to "add them" is exactly how Guy's own
      // lead was once added to a client's base. Say why, once, and stop.
      if (e && e.identityMismatch) { showCaptureToast(`Not saved. ${e.message}`, true); return; }
      showCaptureRescue({
        reason: `Couldn't save to the Portal: ${e.message}`,
        thread,
        prefillName: hdr && hdr.name,
      });
    }
  }

  // A send happened if the click landed on LinkedIn's send button (shadow-aware via composedPath).
  function looksLikeSendButton(el) {
    if (!el || el.nodeType !== 1 || !el.closest) return false;
    const btn = el.closest('button');
    if (!btn) return false;
    const cls = String(btn.className || '');
    const al = (btn.getAttribute('aria-label') || '').toLowerCase();
    const txt = (btn.textContent || '').trim().toLowerCase();
    const inMsgForm = !!btn.closest(selStr('message_send_surface'));
    // KNOWN GAP: this class-name regex is the one LinkedIn-specific matcher NOT in SELECTOR_DEFAULTS.
    // It tests a className string rather than matching a selector, so it doesn't fit the landmark
    // store as-is, and send-detection is too sensitive a path to convert as a drive-by. If LinkedIn
    // renames msg-form__send this needs a code change — the two fallbacks either side (aria/text
    // "send" inside a message surface, and the structural new-UI path below) should carry it
    // meanwhile. Flagged rather than left silent so nobody reads the landmark block as total cover.
    if (/msg-form__send/.test(cls) || (inMsgForm && (al === 'send' || txt === 'send'))) return true;
    // NEW-UI build: the Send button has no usable class/aria — it's a plain "Send" button inside a
    // structurally-matched conversation container (obfuscated classes rule out anything narrower).
    return (al === 'send' || txt === 'send') && !!closestConversationContainer(btn);
  }
  function onSendClick(e) {
    const path = (e.composedPath && e.composedPath()) || [e.target];
    for (const el of path) {
      if (looksLikeSendButton(el)) { console.log('[Wingguy] send button clicked'); scheduleCapture(el, true); return; }
    }
  }
  // LinkedIn also sends on Enter (without Shift) from the composer.
  function onSendKeydown(e) {
    if (e.key !== 'Enter' || e.shiftKey) return;
    const target = deepActiveElement();
    if (!isEditableEl(target) || insideWingguy(target)) return;
    if (!isMessageEditableSafe(target)) return;
    scheduleCapture(target, true);
  }

  // Brief, unobtrusive toast for capture feedback (separate from the panel; bottom-centre).
  function showCaptureToast(text, isError) {
    try {
      const t = document.createElement('div');
      t.className = `wingguy-toast${isError ? ' wingguy-toast-err' : ''}`;
      t.textContent = text;
      document.body.appendChild(t);
      setTimeout(() => { t.classList.add('wingguy-toast-out'); }, 2800);
      setTimeout(() => { t.remove(); }, 3300);
    } catch (_) { /* non-fatal */ }
  }

  // ---- capture rescue card --------------------------------------------------
  // When a capture gate refuses to auto-save, the old error toasts vanished in ~3s and threw the
  // captured conversation away — the human couldn't even read WHY (Deon, 2026-07-28). This card
  // stays until dismissed, says why, previews what was captured, and (when there IS a captured
  // thread) lets the human pick the right lead and save to it. The identity gates exist because
  // GUESSING the person corrupted records (Vera+Doug); a human-confirmed pick removes that risk,
  // so "save it anyway" here does not weaken them.
  let rescueCard = null;
  function dismissCaptureRescue() {
    if (rescueCard) { rescueCard.remove(); rescueCard = null; }
  }
  // newUrl: the /in/ URL to put on a NEWLY created record. Only passed when we know the URL is
  // genuinely unclaimed (the "no lead matched this URL" miss). Never passed when another record
  // already holds it (the wrong-person refusal) — stamping it onto a second record is exactly how
  // duplicate-URL collisions are made — nor when the URL itself is suspect (unresolved /in/ACoA,
  // or a thread we couldn't isolate to one conversation).
  function showCaptureRescue({ reason, caution, thread = [], prefillName = '', newUrl = '' }) {
    try {
      dismissCaptureRescue();
      const canSave = thread.length > 0;
      // All scraped/served text goes in via textContent — never innerHTML — so page content
      // can't smuggle markup into the card.
      const el = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined) n.textContent = text;
        return n;
      };

      const card = el('div', 'wingguy-rescue');
      const head = el('div', 'wingguy-rescue-head');
      head.appendChild(el('span', 'wingguy-rescue-title', "✦ Didn't save to the Portal"));
      const closeBtn = el('button', 'wingguy-rescue-close', '×');
      closeBtn.title = 'Dismiss (nothing will be saved)';
      closeBtn.addEventListener('click', dismissCaptureRescue);
      head.appendChild(closeBtn);
      card.appendChild(head);

      card.appendChild(el('p', 'wingguy-rescue-reason', reason));
      if (caution) card.appendChild(el('p', 'wingguy-rescue-caution', `⚠ ${caution}`));

      if (canSave) {
        const preview = el('div', 'wingguy-rescue-preview');
        for (const m of thread) {
          const line = el('div', 'wingguy-rescue-line');
          line.appendChild(el('span', 'wingguy-rescue-sender', `${(m.sender || 'Unknown').trim()}: `));
          line.appendChild(el('span', '', m.text || ''));
          preview.appendChild(line);
        }
        card.appendChild(preview);

        card.appendChild(el('div', 'wingguy-rescue-label', 'Save it anyway — whose record is this?'));
        const search = el('input', 'wingguy-rescue-search');
        search.type = 'text';
        search.placeholder = 'Type their name…';
        search.value = String(prefillName || '').trim();
        card.appendChild(search);
        const results = el('div', 'wingguy-rescue-results');
        card.appendChild(results);
        const foot = el('div', 'wingguy-rescue-foot');
        const saveBtn = el('button', 'wingguy-rescue-save', 'Save');
        saveBtn.disabled = true;
        foot.appendChild(saveBtn);
        card.appendChild(foot);

        // Typed "Justine Szalay" → first token is the first name, the rest is the surname. Crude,
        // but it's the human's own typing and they see the result on the button before saving.
        const splitTypedName = (raw) => {
          const parts = String(raw || '').trim().split(/\s+/).filter(Boolean);
          return { firstName: parts[0] || '', lastName: parts.slice(1).join(' ') };
        };

        let selected = null; // { mode: 'existing' | 'new', ... }
        const msgs = `${thread.length} message${thread.length === 1 ? '' : 's'}`;
        const setSelected = (pick, row) => {
          selected = pick;
          for (const r of results.children) r.classList.remove('wingguy-rescue-row-sel');
          row.classList.add('wingguy-rescue-row-sel');
          saveBtn.disabled = false;
          saveBtn.textContent = pick.mode === 'new'
            ? `Create ${pick.name} and save ${msgs}`
            : `Save ${msgs} to ${pick.name}`;
        };
        const renderResults = (leads, q) => {
          results.replaceChildren();
          selected = null;
          saveBtn.disabled = true;
          saveBtn.textContent = 'Save';
          if (String(q || '').trim().length < 2) {
            results.appendChild(el('div', 'wingguy-rescue-empty', 'Type at least two letters of their name.'));
            return;
          }
          if (!leads.length) {
            results.appendChild(el('div', 'wingguy-rescue-empty', 'No matching lead — try just a first or last name, or add them below.'));
          }
          for (const l of leads.slice(0, 6)) {
            const name = `${l.firstName || ''} ${l.lastName || ''}`.trim() || '(unnamed lead)';
            const row = el('div', 'wingguy-rescue-row');
            row.appendChild(el('div', 'wingguy-rescue-row-name', name));
            const slug = String(l.linkedinProfileUrl || '').replace(/^https?:\/\/(www\.)?linkedin\.com/, '');
            const sub = [l.company, slug].filter(Boolean).join(' · ');
            if (sub) row.appendChild(el('div', 'wingguy-rescue-row-sub', sub));
            row.addEventListener('click', () => setSelected({
              mode: 'existing',
              id: l.id, name,
              firstName: l.firstName || '', lastName: l.lastName || '',
              email: l.email || '', phone: l.phone || '',
            }, row));
            results.appendChild(row);
          }
          // ...and the escape hatch when they're simply not in the Portal yet. Sits LAST, under the
          // matches, so the eye lands on an existing record first — a new record for someone already
          // in there is a duplicate, which is worse than a moment's reading.
          const { firstName, lastName } = splitTypedName(q);
          if (!firstName) return;
          const newName = `${firstName} ${lastName}`.trim();
          const row = el('div', 'wingguy-rescue-row wingguy-rescue-row-new');
          row.appendChild(el('div', 'wingguy-rescue-row-name', `＋ Add ${newName} to your Portal`));
          row.appendChild(el('div', 'wingguy-rescue-row-sub', newUrl
            ? `New record, then save this conversation onto it · ${newUrl.replace(/^https?:\/\/(www\.)?linkedin\.com/, '')}`
            : 'New record, then save this conversation onto it · no LinkedIn URL - add it in the Portal'));
          row.addEventListener('click', () => setSelected({
            mode: 'new', name: newName, firstName, lastName,
            email: '', phone: '', linkedinProfileUrl: newUrl || '',
          }, row));
          results.appendChild(row);
        };
        let searchTimer = null;
        const runSearch = async () => {
          const q = search.value.trim();
          if (q.length < 2) { renderResults([], q); return; }
          results.replaceChildren(el('div', 'wingguy-rescue-empty', 'Searching…'));
          try {
            // LOOKUP_LEAD's linkedinUrl field is a generic query server-side — names work too.
            const lookup = await bg({ type: 'LOOKUP_LEAD', linkedinUrl: q });
            renderResults((lookup && lookup.leads) || [], q);
          } catch (err) {
            results.replaceChildren(el('div', 'wingguy-rescue-empty', `Search failed: ${err.message}`));
          }
        };
        search.addEventListener('input', () => {
          if (searchTimer) clearTimeout(searchTimer);
          searchTimer = setTimeout(runSearch, 350);
        });
        if (search.value.length >= 2) runSearch();

        saveBtn.addEventListener('click', async () => {
          if (!selected) return;
          const pick = selected;
          const isNew = pick.mode === 'new';
          saveBtn.disabled = true;
          saveBtn.textContent = isNew ? 'Creating…' : 'Saving…';
          try {
            let leadId = pick.id;
            if (isNew) {
              // Raw Airtable field names — POST /leads spreads them onto the record as-is.
              const fields = { 'First Name': pick.firstName };
              if (pick.lastName) fields['Last Name'] = pick.lastName;
              if (pick.linkedinProfileUrl) fields['LinkedIn Profile URL'] = pick.linkedinProfileUrl;
              const created = await bg({ type: 'CREATE_LEAD', fields });
              leadId = created && (created.id || created.recordId);
              if (!leadId) throw new Error('the new record came back without an id');
              console.log(`[Wingguy] rescue-created lead ${pick.name} (${leadId})`, fields);
              saveBtn.textContent = 'Saving…';
            }
            const extras = profferedExtras(
              thread,
              pick.firstName.toLowerCase().trim(),
              pick.lastName.toLowerCase().trim(),
              pick.email,
              pick.phone
            );
            await bg({ type: 'QUICK_UPDATE', leadId, content: formatThreadForApi(thread, { leadName: pick.firstName, sentSince: captureBaseline }), section: 'linkedin', sendProven: newestIsNewSince(captureBaseline, thread), ...extras });
            console.log(`[Wingguy] rescue-saved ${thread.length} messages to ${pick.name}`, extras);
            const verb = isNew ? `✓ Added ${pick.name} and saved` : '✓ Saved';
            const to = isNew ? '' : ` to ${pick.name}`;
            card.replaceChildren(el('div', 'wingguy-rescue-done', `${verb} ${msgs}${to}${extrasNote(extras)}`));

            // A rescue create is made from a MESSAGE THREAD, so nothing here knows who the person
            // actually is — the record lands with a name and a URL and no profile at all. That lead is
            // then invisible to the nightly scorer (it only reads 'To Be Scored') and unreachable by
            // Linked Helper unless the client runs campaigns, so it stays blank forever. Julian had 14
            // of them by 2026-09-02, every one a real conversation.
            //
            // So: fetch their profile in a hidden tab and persist it, which scores them on the spot.
            // AFTER the success card is shown and deliberately not awaited — the save is already done
            // and safe, this takes a few seconds, and it must never make a working flow look slow or
            // failed. The card updates in place if it is still on screen.
            if (isNew && pick.linkedinProfileUrl) {
              bg({ type: 'WG_ENRICH_FROM_PROFILE', leadRecordId: leadId, profileUrl: pick.linkedinProfileUrl })
                .then((r) => {
                  console.log(`[Wingguy] rescue-enrich ${pick.name}:`, r);
                  if (!r || !r.enriched || !card.isConnected) return;
                  const note = r.scored ? ' · profile read and scored' : ' · profile read';
                  const done = card.querySelector('.wingguy-rescue-done');
                  if (done) done.textContent += note;
                })
                .catch((e) => console.log('[Wingguy] rescue-enrich failed (non-fatal):', e && e.message));
            }

            setTimeout(dismissCaptureRescue, 2500);
          } catch (err) {
            saveBtn.disabled = false;
            saveBtn.textContent = isNew ? `Create ${pick.name} and save ${msgs}` : `Save ${msgs} to ${pick.name}`;
            card.appendChild(el('p', 'wingguy-rescue-caution', `⚠ ${isNew ? 'Create' : 'Save'} failed: ${err.message}`));
          }
        });
      } else {
        card.appendChild(el('p', 'wingguy-rescue-hint', 'If this keeps happening, open the browser console and send the [Wingguy] lines.'));
      }

      document.body.appendChild(card);
      rescueCard = card;
    } catch (_) { /* never let the rescue card itself break a capture */ }
  }

  // ---- UI: launcher + full-screen overlay -----------------------------------
  function injectLauncher() {
    if (standDown) return;                   // never put a dead copy's button back on the page
    if (!shouldShowLauncher()) return;
    if (document.getElementById(LAUNCHER_ID)) return;

    const btn = document.createElement('button');
    btn.id = LAUNCHER_ID;
    btn.className = 'wingguy-launcher-btn';
    btn.title = 'Wingguy — or type /wg in the message box';
    btn.innerHTML = `<span class="wingguy-launcher-mark">✦</span><span class="wingguy-launcher-text">Wingguy</span>`;
    btn.addEventListener('click', togglePanel);
    document.body.appendChild(btn);
  }

  function removeLauncher() {
    document.getElementById(LAUNCHER_ID)?.remove();
    closePanel();
  }

  function closePanel() {
    document.getElementById(OVERLAY_ID)?.remove();
  }

  async function togglePanel() {
    if (document.getElementById(OVERLAY_ID)) { closePanel(); return; }
    await openPanel();
  }

  // The full-screen overlay shell: a backdrop + a centred modal with a CONTEXT header.
  function overlayShell() {
    const overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;
    overlay.className = 'wingguy-overlay';
    overlay.innerHTML = `
      <div id="${PANEL_ID}" class="wingguy-modal" role="dialog" aria-label="Wingguy">
        <div class="wingguy-modal-head">
          <div class="wingguy-context">
            <span class="wingguy-context-label">CONTEXT <span class="wingguy-context-as" id="wingguy-context-as"></span></span>
            <span class="wingguy-context-sub" id="wingguy-context-sub"></span>
          </div>
          <button class="wingguy-x" title="Close (Esc)" id="wingguy-close">×</button>
        </div>
        <div class="wingguy-version-notice" id="wingguy-version-notice" hidden></div>
        <div class="wingguy-modal-body" id="wingguy-body"></div>
      </div>
    `;
    document.body.appendChild(overlay);
    overlay.querySelector('#wingguy-close').addEventListener('click', closePanel);
    // No dim backdrop / click-outside-to-close: the overlay is click-through so the
    // LinkedIn page stays usable. Close via the × button or Esc. The panel floats and
    // can be dragged by its header so you can see (and use) the page underneath.
    makeDraggable(overlay.querySelector('#' + PANEL_ID));
    return overlay;
  }

  // Drag the panel by its CONTEXT header. On first grab we switch the modal from the
  // centring flex flow to fixed left/top (seeded from its current on-screen box) so it
  // stays put wherever it's dropped. Grabs that start on the × button are ignored.
  function makeDraggable(modal) {
    if (!modal) return;
    const head = modal.querySelector('.wingguy-modal-head');
    if (!head) return;
    let startX = 0, startY = 0, baseLeft = 0, baseTop = 0, dragging = false;

    const onMove = (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX, dy = e.clientY - startY;
      // Keep at least a sliver on-screen so the panel can't be lost off an edge.
      const maxLeft = window.innerWidth - 60;
      const maxTop = window.innerHeight - 40;
      modal.style.left = Math.min(Math.max(baseLeft + dx, 60 - modal.offsetWidth), maxLeft) + 'px';
      modal.style.top = Math.min(Math.max(baseTop + dy, 0), maxTop) + 'px';
    };
    const onUp = () => {
      dragging = false;
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('mouseup', onUp, true);
    };

    head.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;                       // left button only
      if (e.target.closest('#wingguy-close')) return;   // don't hijack the close button
      const rect = modal.getBoundingClientRect();
      if (!modal.classList.contains('wingguy-floating')) {
        // Freeze current position, then switch to fixed left/top for free movement.
        modal.classList.add('wingguy-floating');
        modal.style.width = rect.width + 'px';
        modal.style.left = rect.left + 'px';
        modal.style.top = rect.top + 'px';
      }
      startX = e.clientX; startY = e.clientY;
      baseLeft = rect.left; baseTop = rect.top;
      dragging = true;
      document.addEventListener('mousemove', onMove, true);
      document.addEventListener('mouseup', onUp, true);
      e.preventDefault();
    });
  }

  function setContextSub(html) {
    const el = document.getElementById('wingguy-context-sub');
    if (el) el.innerHTML = html;
  }

  function setBody(html) {
    const body = document.getElementById('wingguy-body');
    if (body) body.innerHTML = html;
    return body;
  }

  // ---- "how is my version?" (0.3.41) ------------------------------------------------------
  // The server knows which version it is handing out and whether this one has a known fault; the
  // extension only asks and shows the answer. The wording, and the decision to pause a version
  // from saving, live on the server (content/extension-policy.json) so they can change without a
  // new extension - the point being that a client who updates by hand is never left running a
  // faulty version silently, and never has to be emailed "update urgently" (Guy, 5 Nov 2026).
  // No answer, or an answer with no notice, shows nothing at all.
  let extStatus = null;
  let extStatusAt = 0;
  const EXT_STATUS_MAX_AGE_MS = 30 * 60 * 1000;
  async function refreshExtStatus() {
    if (extStatus && Date.now() - extStatusAt < EXT_STATUS_MAX_AGE_MS) return extStatus;
    try {
      const data = await bg({ type: 'WG_EXT_STATUS' });
      if (data && data.ok) { extStatus = data; extStatusAt = Date.now(); }
    } catch (_) { /* no answer = no notice */ }
    return extStatus;
  }
  function renderVersionNotice() {
    const slot = document.getElementById('wingguy-version-notice');
    if (!slot) return;
    const notice = extStatus && extStatus.notice;
    slot.textContent = '';
    if (!notice || !notice.text) { slot.hidden = true; return; }
    slot.hidden = false;
    slot.classList.toggle('wingguy-version-notice-pause', notice.tone === 'pause');
    const text = document.createElement('span');
    text.textContent = notice.text;       // server wording, shown as text - never as HTML
    slot.appendChild(text);
    if (notice.action === 'open-install' && notice.button) {
      const btn = document.createElement('button');
      btn.className = 'wingguy-link wingguy-version-notice-btn';
      btn.textContent = notice.button;
      btn.addEventListener('click', () => { bg({ type: 'OPEN_INSTALL_PAGE' }).catch(() => {}); });
      slot.appendChild(btn);
    }
  }
  // A paused version says so once per page, not on every send.
  let pausedToastShown = false;
  function notePausedSave(message) {
    console.log('[Wingguy] this version is paused from saving conversations - nothing was saved');
    if (pausedToastShown) return;
    pausedToastShown = true;
    showCaptureToast(message || 'Not saved - Wingguy needs updating first. Open Wingguy to get it.', true);
  }

  async function openPanel() {
    if (standDown) return;                  // a newer copy owns this tab; it will answer this /wg
    overlayShell();
    setBody(`<div class="wingguy-muted">Reading this profile… (scanning the page)</div>`);

    // Auth check first — a clear message beats a cryptic 401. Three outcomes, three different fixes:
    // our own context is dead (refresh), the worker didn't answer (refresh), or the browser genuinely
    // has no Portal credentials (one click). All three used to print "Not signed in", which for a
    // client reads as "your account is broken" when the usual cause was just a stale tab.
    if (!extensionAlive()) { renderRefreshCard(); return; }
    let auth = null;
    try { auth = await bg({ type: 'CHECK_AUTH' }); } catch (_) { auth = null; }
    if (!auth) { renderRefreshCard(); return; }
    if (!auth.authenticated) { renderConnectCard(); return; }

    // Ask the server how this version stands and show its notice, if any. Not awaited: a slow or
    // missing answer must never hold the panel up.
    refreshExtStatus().then(renderVersionNotice).catch(() => {});

    // Who is Wingguy signed in as, and is that the person on this LinkedIn? Asked BEFORE the page
    // is read, because the read is what saves the thread and creates leads. Only a definite "no"
    // stops here - a name that can't be read, or a check that can't be made, carries on as before.
    let who = null;
    try { who = await bg({ type: 'WG_IDENTITY' }); } catch (_) { who = null; }
    if (who && who.matches === false) { renderWrongPersonCard(who); return; }
    setDraftingAs(who && who.clientName);
    // No Claude key behind this client: say so now, before the page is read, not after the whole
    // profile has been read and the draft fails (Guy McPhee, 13 Oct 2026). After the refresh check
    // on purpose - a stale tab cannot reach the server to ask.
    if (who && who.claudeKey && who.claudeKey.ready === false) { renderClaudeKeyCard(); return; }

    const profile = await scrapeProfile();
    if (!profile.name && !profile.headline && !profile.about && !profile.pageText) {
      setBody(`<div class="wingguy-warn">Couldn't read anything from this page. Make sure you're on a person's /in/ profile, then reopen.</div>`);
      return;
    }

    // Load the templates (cached after first fetch) — used for the override list + pill labels.
    if (!templates) {
      try {
        const data = await bg({ type: 'WINGGUY_GET_TEMPLATES' });
        templates = (data && data.templates) || [];
      } catch (e) {
        setBody(`<div class="wingguy-warn">Couldn't load templates: ${escapeHtml(e.message)}</div>`);
        return;
      }
    }

    // Read the open thread (if any) and auto-route. A freshly-opened message bubble renders its
    // history async, so if the first read is empty, give it a beat and try once more before deciding.
    await expandThreadSeeMore(currentThreadContainer()); // read full text, never a collapsed bubble
    let thread = scrapeOpenThread();
    if (!thread.length) { await sleep(400); thread = scrapeOpenThread(); }
    console.log('[Wingguy] thread messages read:', thread.length, thread.map((m) => m.sender));
    // Snapshot the thread to the Portal on OPEN too — not just on send — so a lead's reply that you
    // READ but haven't answered still lands on their record (previously capture only fired on your
    // own send). Reuses the exact on-send path + its guards (needs a /in/ URL and the lead as a
    // participant; skips silently otherwise, never overwriting with an empty/foreign thread). The
    // 1.8s debounce coalesces with a send if you open then reply, so it still captures just once.
    if (thread.length) scheduleCapture((lastFocusedEditable && lastFocusedEditable.isConnected) ? lastFocusedEditable : null);
    renderRoute(profile, thread);
  }

  // ---- the "can't start yet" cards -------------------------------------------
  // Client-facing wording rules: name the cause in plain English, put the fix on a button, and never
  // ask them to go and do plumbing in another tab and then remember to come back and retype /wg.

  // The tab is running a pre-update copy of the extension (or the worker didn't answer). A refresh is
  // the whole fix, so say that and offer the button.
  function renderRefreshCard() {
    const body = setBody(`
      <div class="wingguy-warn">Wingguy has been updated, so this tab is still running the old copy.</div>
      <p class="wingguy-muted">Refresh the page, then type /wg again.</p>
      <div class="wingguy-row"><button class="wingguy-primary" id="wingguy-refresh-page">Refresh this page</button></div>
    `);
    body?.querySelector('#wingguy-refresh-page')?.addEventListener('click', () => location.reload());
  }

  // Always-on answer to "who is this drafting as?" - the one thing the panel never used to say, which
  // is how a draft signed with a client's name got as far as the Insert button (Guy, 2026-09-30).
  function setDraftingAs(name) {
    const el = document.getElementById('wingguy-context-as');
    if (el) el.textContent = name ? `· drafting as ${name}` : '';
  }

  // Wingguy is signed in as one person and LinkedIn as another. Nothing has been read, drafted or
  // saved at this point. The fix is Disconnect (the toolbar icon) and then their own Portal - spelt
  // out, because the owner is now kept on purpose and opening a Portal alone will not switch it.
  // No "Open my Portal" button here on purpose: the Portal remembers the last link it was opened
  // with, so in the browser where this happened the button would reopen the WRONG person's Portal.
  function renderWrongPersonCard(who) {
    setDraftingAs('');
    setContextSub('');
    setBody(`
      <div class="wingguy-warn">This LinkedIn is signed in as ${escapeHtml(who.viewerName || 'someone else')}, but Wingguy here is signed in as ${escapeHtml(who.clientName || 'another account')}.</div>
      <p class="wingguy-muted">Nothing has been drafted or saved. To put it right:</p>
      <p class="wingguy-muted">1. Click the Wingguy icon in the browser toolbar and choose Disconnect.<br>2. Open your own Portal link - the one that was sent to you.<br>3. Come back to this tab and type /wg again.</p>
    `);
  }

  // A client on their own Claude key who has not put one in yet. Drafting runs on it, so nothing
  // here can work until it is saved. The button opens their own key box; the panel then watches
  // for the key and carries on by itself, so there is no coming back to retype /wg.
  function renderClaudeKeyCard() {
    const body = setBody(`
      <div class="wingguy-warn">Your Claude key isn't set up yet, so Wingguy can't write anything for you.</div>
      <p class="wingguy-muted">It's a key from your own Anthropic account that pays for the drafting - about fifteen minutes to make, once. Paste it into your Portal and I'll carry on here.</p>
      <div class="wingguy-row"><button class="wingguy-primary" id="wingguy-open-claude-key">Paste my key in</button></div>
      <p class="wingguy-muted">Not made one yet? <a href="https://knowaguy.com.au/your-claude-key" target="_blank" rel="noopener">Here's how, step by step</a>.</p>
      <div class="wingguy-status" id="wingguy-claude-key-status"></div>
    `);
    body?.querySelector('#wingguy-open-claude-key')?.addEventListener('click', async () => {
      const status = () => document.getElementById('wingguy-claude-key-status');
      try { await bg({ type: 'OPEN_CLAUDE_KEY' }); } catch (_) { renderRefreshCard(); return; }
      if (status()) status().textContent = 'Waiting for your key to be saved…';
    });
    waitForClaudeKey();
  }

  // Ask every few seconds whether the key has landed, then open the panel for real. Stops when the
  // panel is closed or the card is replaced; gives up after twenty minutes (making a key is mostly
  // Anthropic's website, and fifteen minutes is the honest estimate).
  async function waitForClaudeKey() {
    for (let i = 0; i < 240; i++) {
      await sleep(5000);
      if (!document.getElementById(OVERLAY_ID)) return;
      if (!document.getElementById('wingguy-claude-key-status')) return;
      let who = null;
      try { who = await bg({ type: 'WG_IDENTITY' }); } catch (_) { continue; }
      if (who && who.claudeKey && who.claudeKey.ready === true) { closePanel(); openPanel(); return; }
    }
    const status = document.getElementById('wingguy-claude-key-status');
    if (status) status.textContent = 'Still no key. Once it is saved in your Portal, type /wg here again.';
  }

  // This browser has never had the Portal open (fresh install, new browser profile, or Disconnect was
  // used). One click opens it; the Portal's own script hands the credentials over, and we pick the
  // panel back up ourselves rather than making them retype the trigger.
  function renderConnectCard() {
    const body = setBody(`
      <div class="wingguy-warn">Wingguy isn't linked to your Portal in this browser yet.</div>
      <p class="wingguy-muted">Open your Portal once and it links itself - leave this tab where it is and I'll carry on here.</p>
      <div class="wingguy-row"><button class="wingguy-primary" id="wingguy-open-portal">Open my Portal</button></div>
      <div class="wingguy-status" id="wingguy-connect-status"></div>
    `);
    body?.querySelector('#wingguy-open-portal')?.addEventListener('click', async () => {
      const status = () => document.getElementById('wingguy-connect-status');
      const btn = document.getElementById('wingguy-open-portal');
      if (btn) btn.disabled = true;
      if (status()) status().textContent = 'Opening your Portal in a new tab…';
      try { await bg({ type: 'OPEN_PORTAL' }); } catch (_) { renderRefreshCard(); return; }
      if (status()) status().textContent = 'Waiting for your Portal to link up… (if it asks you to log in, do that)';
      waitForPortalLink();
    });
  }

  // Poll for the credentials landing in extension storage, then reopen the panel for real. Stops if
  // the panel is closed, if the card is replaced, or after a minute.
  async function waitForPortalLink() {
    for (let i = 0; i < 60; i++) {
      await sleep(1000);
      if (!document.getElementById(OVERLAY_ID)) return;                  // they closed it — let it go
      if (!document.getElementById('wingguy-connect-status')) return;    // card replaced — not ours
      let auth = null;
      try { auth = await bg({ type: 'CHECK_AUTH' }); } catch (_) { renderRefreshCard(); return; }
      if (auth && auth.authenticated) { closePanel(); openPanel(); return; }
    }
    const status = document.getElementById('wingguy-connect-status');
    if (status) status.textContent = 'Still not linked. Log in on the Portal tab, then type /wg here again.';
  }

  function templateLabel(id) {
    const t = (templates || []).find((x) => x.id === id);
    return t ? t.label : id;
  }

  // The CONTEXT header: just who we're working with. (The old Thanks/Reply mode tabs are gone —
  // 2026-06-28 — the unified chat agent works out the move itself; Guy steers it in chat.)
  function renderContext(profile) {
    const g = profile.group;
    const who = g
      ? `Group: ${escapeHtml((g.participants || []).map((p) => p.name).join(', ') || g.title || 'several people')} <span class="wingguy-muted">· replying to ${escapeHtml(profile.name || '?')}</span>`
      : `${escapeHtml(profile.name || '(name not found)')}${profile.headline ? ` <span class="wingguy-muted">· ${escapeHtml(profile.headline)}</span>` : ''}`;
    // Say it plainly when a gap actually changes what they're about to get. No error codes, no
    // landmark names — and it says someone is already on it, because a known issue lands very
    // differently from a product that has quietly gone vague on you.
    const notice = draftGapNotice(profile);
    const noticeHtml = notice ? `<div class="wingguy-muted">${escapeHtml(notice)}</div>` : '';
    // Posts read went silently blind once (2026-08); this one muted line is the at-a-glance proof of
    // life. On a profile read it always shows; on the messaging surface only when posts actually
    // arrived (same-person salvage or the hidden-tab read) — "none found" would be ambiguous there.
    const nPosts = Array.isArray(profile.recentPosts) ? profile.recentPosts.length : 0;
    const postsHtml = (profile._wgSurface === 'profile' || nPosts)
      ? `<div class="wingguy-muted">recent posts: ${nPosts ? `${nPosts} found` : 'none found'}</div>` : '';
    setContextSub(`<span class="wingguy-context-who">${who}</span>${postsHtml}${noticeHtml}`);
  }

  // Top-level: set the header, then open the unified chat. The agent reads the profile + thread and
  // works out the move (thanks opener / warm-reply follow-up / reply / suggest times / book).
  function renderRoute(profile, thread) {
    renderContext(profile);
    const pageLen = (profile.pageText || '').length;
    if (profile.nameSource && profile.nameSource !== 'page') {
      console.log(`[Wingguy] name from ${profile.nameSource} (DOM h1 not matched); page content chars=${pageLen}`);
    }
    startChat(profile, thread);
  }

  async function autoDraftThanks(profile, thread, forcedTemplateId) {
    setBody(`<div class="wingguy-muted">Reading the profile and drafting in your voice…</div>`);
    try {
      const data = await bg({
        type: 'WINGGUY_DRAFT_THANKS',
        templateId: forcedTemplateId || 'auto',
        profile,
        conversation: thread,
      });
      renderDraftStep(data.draft || '', data.model || '', {
        onRegenerate: () => autoDraftThanks(profile, thread, data.templateId),
        templateId: data.templateId,
        autoDetected: !!data.autoDetected,
        onPickTemplate: (id) => autoDraftThanks(profile, thread, id),
      });
    } catch (e) {
      renderError(e, () => renderRoute(profile, thread, 'thanks'));
    }
  }

  // ── Slice 2 BIG half: the WHOLE panel is one tool-using CHAT (unified 2026-06-28) ───────────
  // A pinned editable draft (Insert/Copy → Guy sends) above a chat box wired to POST
  // /api/wingguy/chat (via WG_CHAT). The agent reads the profile + thread and works out the move
  // itself (thanks opener / warm-reply follow-up / reply / suggest times / book), drafts in Guy's
  // voice using his campaign templates, and Guy steers it conversationally. The lead's email (for
  // the invite) is looked up in the background and passed each turn. STATELESS backend: we resend
  // the running `messages` array (incl. tool blocks) each turn and store what comes back.
  let chatState = null; // { profile, thread, messages, leadEmail, draft }

  // ---- portalGate (pure; lifted by tests/wingguy-thin-portal-record.test.js) ----
  // Should the panel read the lead's LinkedIn profile before drafting? THE SERVER DECIDES (0.3.47):
  // its lookup answer carries readProfile true/false and the panel simply obeys, so the rule can
  // change with no extension update. Until 0.3.47 the panel decided for itself - any Portal match
  // counted as "the gaps are filled" - so a lead who was in the Portal as a bare record (a name, an
  // address and a town) never got the read and was drafted blind on every turn (monitor alert,
  // 8 Dec 2026 - one client, 6 of 7 turns in a day).
  // No instruction (lookup failed, or a server from before the field) keeps the old rule: read
  // only when the lead is not in the Portal.
  function portalLeavesDraftBlind(inPortal) {
    if (inPortal && typeof inPortal.readProfile === 'boolean') return inPortal.readProfile;
    return !inPortal || !inPortal.found;
  }
  // ---- end portalGate ----

  async function startChat(profile, thread) {
    chatState = { profile, thread, messages: [], leadEmail: '', draft: '' };
    renderChatShell();
    // profile.profileUrl is already un-scrambled at the source (scrapeProfile). Guard anyway: never look
    // the lead up by a scrambled /in/ACoA… URL (it's guaranteed to miss → no email → booking can't build
    // the invite and the agent reports it "can't write", Deepti 2026-07-01) — fall back to the name.
    const u = profile.profileUrl || '';
    const lookupQuery = (/\/in\/ACoA/i.test(u) ? '' : u) || profile.name || '';
    // Look up the lead's email (for the calendar invite) in the background — non-blocking.
    const portalLookup = bg({ type: 'WG_CAL_LOOKUP', query: lookupQuery })
      .then((r) => { if (r && r.found && r.email) chatState.leadEmail = r.email; return r; })
      .catch(() => null);
    // THIN + NOT IN PORTAL (Julian/Vinit, 2026-08-12): opened from Messages, the page has only a
    // name — and the Portal has nobody to fill the gaps, so the drafter would be flying blind.
    // ONE in-page fetch of their profile page (same session-carried GET the ACoA resolver already
    // does) pulls their real headline/About so the first draft is personalised, not generic. The
    // Portal check reuses the lookup call already in flight — a Portal-matched lead costs nothing
    // extra and keeps LinkedIn as the source of LAST resort, never the routine path.
    // Two reasons to open the hidden-tab profile read, with different gates:
    // - THIN (no About, no page text): the drafter is blind. Portal-gated — a Portal match already
    //   fills the gaps, and LinkedIn stays the source of LAST resort (Julian/Vinit 2026-08-12).
    // - FRESH-CONNECTION draft from the messaging surface with no post material: posts are the
    //   hook, and the Portal CANNOT have them (they're this week's content, Luke 2026-08-19) — so
    //   this one deliberately bypasses the Portal gate. Bounded to early threads (≤2 messages);
    //   in an established conversation the thread itself is the material, not worth ~5s per turn.
    // - QUIET THREAD (Guy 2026-09-13): an established conversation that has sat silent for a
    //   fortnight or more is a reconnect, and the reconnect's best opener is what they posted
    //   THIS week - not the stale thread. Same fetch, same Portal bypass. A thread whose day
    //   labels we can't read stays on the old rule (null = don't know, not "stale").
    const wantThin = !profile.about && !profile.pageText;
    const quietDays = threadQuietDays(thread);
    const quietThread = quietDays != null && quietDays >= WG_QUIET_THREAD_DAYS;
    const wantPosts = profile._wgSurface === 'messaging'
      && !profile._wgPostsKept
      && (!thread || thread.length <= 2 || quietThread)
      && !(profile.recentPosts || []).length;
    if (quietThread) console.log(`[Wingguy] thread quiet for ${quietDays} days — reading their recent posts for the reconnect`);
    if ((wantThin || wantPosts) && profile.profileUrl) {
      let fetchIt = wantPosts;
      if (!fetchIt) {
        // 0.3.47: the server's lookup answer says whether to read - the panel obeys.
        fetchIt = portalLeavesDraftBlind(await portalLookup);
      }
      if (fetchIt) {
        const extras = await fetchProfileExtras(profile.profileUrl);
        // experienceText rides with pageText: the hidden-tab read is the only source of the lead's
        // current-role city when /wg runs from a thread over someone ELSE's page.
        for (const k of ['headline', 'about', 'location', 'pageText', 'experienceText']) {
          if (extras && extras[k] && !chatState.profile[k]) chatState.profile[k] = extras[k];
        }
        // Arrays don't fit the truthiness merge above (an empty [] is truthy, so posts would never
        // land) — merged explicitly, only when the thread scrape had none.
        if (extras && Array.isArray(extras.recentPosts) && extras.recentPosts.length
            && !(chatState.profile.recentPosts || []).length) {
          chatState.profile.recentPosts = extras.recentPosts;
        }
        // The header rendered before this read — repaint so the posts count reflects what the
        // draft will actually be built from.
        renderContext(chatState.profile);
      }
    }
    // Auto-kick the first turn (hidden). THREE kickoffs, chosen by what the LEAD has done - not by
    // whether the thread is empty. A thread holding only the coach's own connection note is still a
    // first touch (classifyMode says so), but it used to get the "read the conversation, give me the
    // next message" wording - the strongest push in the whole prompt toward "following on from my
    // note" (Daniela Cavalletti 2026-09-15, the third time after Luke 9 Aug and Alix 21 Aug). The
    // server now refuses that opener too; this stops the panel asking for it in the first place.
    // A coach message that already asked for a call is stage 2 (nudge), which keeps the open wording.
    const hasThread = !!(thread && thread.length);
    const coachAskedToMeet = hasThread && thread.some((m) =>
      classifyMode([m], profile.name) === 'thanks' && /\b(zoom|teams|google meet|meet\b|meeting|call|chat|catch[- ]?up|coffee)\b/i.test(String(m.text || '')));
    const handshakeOnly = hasThread && classifyMode(thread, profile.name) === 'thanks' && !coachAskedToMeet;
    const kickoff = !hasThread
      ? '(Opened on this connection — no reply from them yet. Draft my thanks-for-connecting opener in my voice, using the campaign template.)'
      : handshakeOnly
        ? '(Opened from the LinkedIn conversation above. Everything in it is MINE — they accepted my connection request and have not said anything, and my note never asked for a meeting. So this is my FIRST real message, not a follow-up: draft my thanks-for-connecting opener from the campaign template, opening with "Thanks for connecting." and ending on the meeting ask. Do not refer to my earlier note.)'
        : '(Opened from the LinkedIn conversation above. Read where things stand and give me the best next message to send — and if it\'s time to offer a meeting, suggest some times.)';
    sendChatTurn(kickoff, { hidden: true });
  }

  function renderChatShell() {
    setBody(`
      <div class="wingguy-chat">
        <div class="wingguy-draftwrap" id="wg-draftwrap" style="display:none;">
          <div class="wingguy-draftlabel">Message to send <span class="wingguy-muted">— edit or accept, then Insert</span></div>
          <textarea class="wingguy-draft" id="wingguy-draft" rows="10"></textarea>
          <div class="wingguy-row">
            <button class="wingguy-primary" id="wingguy-insert">Insert into LinkedIn</button>
            <button class="wingguy-secondary" id="wingguy-copy">Copy</button>
          </div>
          <div class="wingguy-status" id="wingguy-status"></div>
        </div>
        <div class="wingguy-chatlog" id="wg-chatlog"></div>
        <div class="wingguy-chatinput">
          <textarea id="wg-chat-text" rows="2" placeholder="Talk to Wingguy — e.g. “suggest some times”, “book the Tuesday one”, “make it warmer”"></textarea>
          <button class="wingguy-primary" id="wg-chat-send">Send</button>
        </div>
      </div>
    `);

    const getText = () => (document.getElementById('wingguy-draft') || {}).value || '';
    const statusEl = () => document.getElementById('wingguy-status');

    const insertBtn = document.getElementById('wingguy-insert');
    // Panel closed while the chat was still opening (Esc / × / a LinkedIn re-render pulling the
    // launcher): setBody quietly wrote into nothing, so there is nothing to wire — stop here instead
    // of crashing on a null button (the red chrome://extensions Errors entry Julian hit, 2026-08-12).
    if (!insertBtn) return;
    insertBtn.addEventListener('mousedown', (e) => e.preventDefault()); // keep the composer's caret
    insertBtn.addEventListener('click', async () => {
      // Stash the AI's ORIGINAL draft (learn-from-my-edit) — chatState.draft, not the textarea,
      // so panel edits count as the human's edits when the send is paired against it.
      stashGeneratedDraft((chatState && chatState.draft) || getText(), chatState && chatState.profile);
      const res = await insertIntoComposer(getText());
      if (res.ok) { closePanel(); return; }
      const s = statusEl();
      s.className = 'wingguy-status wingguy-warn-inline';
      s.textContent = 'Click inside LinkedIn\'s message box first (cursor blinking in it), then Insert — or use Copy.';
    });
    document.getElementById('wingguy-copy').addEventListener('click', async () => {
      stashGeneratedDraft((chatState && chatState.draft) || getText(), chatState && chatState.profile);
      const ok = await copyDraft(getText());
      const s = statusEl();
      s.className = ok ? 'wingguy-status wingguy-ok' : 'wingguy-status wingguy-warn-inline';
      s.textContent = ok ? '✓ Copied — click in the message box and paste (Ctrl+V).' : 'Copy blocked — select the text and copy manually.';
    });

    const textEl = document.getElementById('wg-chat-text');
    const fire = () => {
      const t = (textEl.value || '').trim();
      if (!t) return;
      textEl.value = '';
      sendChatTurn(t);
    };
    document.getElementById('wg-chat-send').addEventListener('click', fire);
    textEl.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); fire(); } });
    textEl.focus();
  }

  function appendBubble(role, text) {
    const log = document.getElementById('wg-chatlog');
    if (!log) return null;
    const div = document.createElement('div');
    div.className = `wingguy-bubble wingguy-bubble-${role}`;
    div.textContent = text;
    log.appendChild(div);
    log.scrollTop = log.scrollHeight;
    return div;
  }

  // A "working…" bubble: spinner + a status line that walks the steps the agent actually runs
  // (indicative timing, not live-wired). Returns { stop() } which clears the timer and removes it.
  function showThinking(firstTurn) {
    const log = document.getElementById('wg-chatlog');
    if (!log) return { stop() {} };
    const div = document.createElement('div');
    div.className = 'wingguy-bubble wingguy-bubble-wg wingguy-thinking';
    div.innerHTML = '<span class="wingguy-spinner"></span><span class="wingguy-thinking-text"></span>';
    log.appendChild(div);
    log.scrollTop = log.scrollHeight;
    const steps = firstTurn
      ? ['Reading the conversation…', 'Working out the best next message…', 'Writing your draft…']
      : ['Thinking…', 'Checking your calendar…', 'Writing your message…'];
    const textEl = div.querySelector('.wingguy-thinking-text');
    textEl.textContent = steps[0];
    let i = 0;
    const timer = setInterval(() => {
      i = Math.min(i + 1, steps.length - 1);
      textEl.textContent = steps[i];
      log.scrollTop = log.scrollHeight;
    }, 2200);
    return { stop() { clearInterval(timer); div.remove(); } };
  }

  function setChatDraft(text) {
    if (chatState) chatState.draft = text;
    const ta = document.getElementById('wingguy-draft');
    const wrap = document.getElementById('wg-draftwrap');
    if (wrap) wrap.style.display = '';
    if (ta) {
      ta.value = text;
      // Auto-grow to show the whole message (no inner scrollbar), capped so it can't take the whole screen.
      ta.style.height = 'auto';
      ta.style.height = Math.min(ta.scrollHeight + 4, Math.round(window.innerHeight * 0.45)) + 'px';
      ta.scrollIntoView({ block: 'nearest' });
    }
  }

  // One chat turn, started then collected (0.3.42). A turn takes 20-40+ s, and a single request held
  // open that long was cut by the browser at about 30 s - Render logged ~1 turn in 11 as "client
  // closed" (30 Oct - 9 Nov 2026), and each was a finished draft thrown away behind "Couldn't reach
  // Wingguy right now" (David Gould, 4 Nov). Now the server answers the start at once with a job id
  // and this asks for the result every couple of seconds. Asking from HERE (not from the background
  // worker) matters: each ask is a fresh message, which also keeps the worker from being shut down.
  // A dropped ask is retried; an error the turn itself returned is thrown as /chat would have.
  const CHAT_POLL_MS = 2000;
  const CHAT_MAX_WAIT_MS = 4 * 60 * 1000;
  const CHAT_TRANSIENT = /failed to fetch|networkerror|network error|message port|message channel|no response from background|receiving end/i;
  // WHEN THE START FAILS (0.3.46, 26 Nov 2026). Dean Hobin's panel lost the link on every try from
  // 23 Nov and not one request reached the server, while the old one-shot door had drafted for him
  // until 11 Nov. Two things now happen on a dropped start: the old door is tried, so he can keep
  // working, and a fault report goes to the server with the browser's own words and how far the
  // request got (the worker's trail, read straight from storage). The fallback is a bridge - take it
  // out once the report has shown the cause and the start is fixed.
  function readChatTrace() {
    return new Promise((resolve) => {
      try { chrome.storage.local.get(['wgChatTrace'], (d) => resolve((d && d.wgChatTrace) || null)); }
      catch (_) { resolve(null); }
    });
  }
  async function reportPanelError(report) {
    try {
      const t = await readChatTrace();
      const full = {
        step: report.step,
        error: report.error,
        fallback: report.fallback,
        trace: { id: report.traceId, panel: report.panel || null, worker: t && t.id === report.traceId ? t : null, workerLast: t && t.id !== report.traceId ? t : null },
        extensionVersion: (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().version) || '',
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
        at: new Date().toISOString(),
      };
      await new Promise((resolve) => {
        try {
          chrome.storage.local.get(['wgPanelErrors'], (d) => {
            const list = (Array.isArray(d && d.wgPanelErrors) ? d.wgPanelErrors : []).concat([full]).slice(-10);
            chrome.storage.local.set({ wgPanelErrors: list }, resolve);
          });
        } catch (_) { resolve(); }
      });
      await bg({ type: 'WG_PANEL_ERROR_FLUSH' }).catch(() => null);
    } catch (_) { /* a fault report must never become a second fault */ }
  }
  async function startByOldDoor(payload, firstErr, traceId, panel) {
    try {
      const data = await bg({ type: 'WG_CHAT', payload });
      reportPanelError({ step: 'start', error: firstErr.message, traceId, panel, fallback: 'old door worked' });
      return data;
    } catch (e2) {
      reportPanelError({ step: 'start', error: firstErr.message, traceId, panel, fallback: `old door failed: ${(e2 && e2.message) || ''}` });
      throw firstErr;
    }
  }

  async function runChatTurn(payload) {
    const traceId = Math.random().toString(36).slice(2, 10);
    const panel = { asked: Date.now() };
    let started;
    try {
      started = await bg({ type: 'WG_CHAT_START', payload, traceId });
    } catch (e) {
      if (!CHAT_TRANSIENT.test((e && e.message) || '')) throw e;
      panel.failed = Date.now();
      return startByOldDoor(payload, e, traceId, panel);
    }
    if (started && started.legacy) return started.data;           // server without the new doors yet
    const jobId = started && started.jobId;
    if (!jobId) return started;                                    // never expected; hand back what came
    const deadline = Date.now() + CHAT_MAX_WAIT_MS;
    let misses = 0;
    while (Date.now() < deadline) {
      await sleep(CHAT_POLL_MS);
      let r;
      try {
        r = await bg({ type: 'WG_CHAT_RESULT', jobId });
      } catch (e) {
        if (CHAT_TRANSIENT.test((e && e.message) || '') && ++misses <= 5) continue;
        if (CHAT_TRANSIENT.test((e && e.message) || '')) {
          reportPanelError({ step: 'collect', error: e.message, traceId, panel: { ...panel, failed: Date.now(), jobId }, fallback: 'none' });
        }
        throw e;
      }
      misses = 0;
      if (r && r.done === false) continue;
      return r;
    }
    throw new Error('Wingguy is taking much longer than usual on this one - please ask again in a minute.');
  }

  async function sendChatTurn(text, opts = {}) {
    if (!chatState || chatState.busy) return;
    chatState.busy = true;
    const sendBtn = document.getElementById('wg-chat-send');
    if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = '…'; }
    if (!opts.hidden) appendBubble('me', text);
    chatState.messages.push({ role: 'user', content: text });
    const thinking = showThinking(!!opts.hidden);
    try {
      const data = await runChatTurn({
        profile: chatState.profile,
        conversation: chatState.thread,
        messages: chatState.messages,
        leadEmail: chatState.leadEmail || undefined,
      });
      thinking.stop();
      // The server returns the FULL running history (incl. tool blocks) — store it for the next turn.
      if (data && Array.isArray(data.messages)) chatState.messages = data.messages;
      const reply = (data && data.reply) || '';
      if (reply) appendBubble('wg', reply);
      if (data && data.draft) setChatDraft(data.draft);
      if (data && data.booked) appendBubble('sys', `✓ Calendar invite created${data.booked.title ? ` — ${data.booked.title}` : ''}.`);
      if (!reply && !(data && data.draft)) appendBubble('wg', '(No response — try rephrasing.)');
      // Enrich contact: the server flags this when a lead was just created OR Guy asked to refresh an
      // existing lead's details (data.enrichContact.manual). Read their LinkedIn Contact Info and patch
      // any MISSING email/phone. Fire-and-forget (own status bubble) so it never holds the panel; it runs
      // ONLY when flagged — never on an ordinary turn (Guy's cost rule, 2026-07-08).
      if (data && data.enrichContact && data.enrichContact.leadRecordId) enrichLeadContact(data.enrichContact);
    } catch (e) {
      thinking.stop();
      // The backend returns friendly, complete sentences for transient Claude errors (busy /
      // rate-limited / hiccup) — show those as-is. Only frame raw or technical failures (network
      // "Failed to fetch", a bare "529 {…}", "Chat failed: 500") with our own calm fallback, so the
      // user never sees a status code or JSON blob.
      const msg = (e && e.message) || '';
      // The browser's own words for "the page lost the extension's worker" ("The message port closed
      // before a response was received.", "Extension context invalidated.") are whole sentences, so
      // they passed the looksFriendly test and were shown raw - Roland Illyes, 12 Nov 2026, asked
      // Wingguy Learning what it meant. They get our own words and the one thing that fixes it (0.3.44).
      const browserDropped = CHAT_TRANSIENT.test(msg) || /extension context invalidated/i.test(msg);
      const looksFriendly = !browserDropped && /\s/.test(msg) && msg.length > 25 && !/^\d{3}\b/.test(msg) && !/^[A-Za-z ]+failed:/i.test(msg);
      appendBubble('sys', browserDropped
        ? "Wingguy lost its link to your browser for a moment - press Send again. If it happens twice, refresh this LinkedIn page and type /wg again."
        : (looksFriendly ? msg : "Couldn't reach Wingguy right now - give it a moment and try again."));
    } finally {
      if (chatState) chatState.busy = false;
      const btn = document.getElementById('wg-chat-send');
      if (btn) { btn.disabled = false; btn.textContent = 'Send'; }
    }
  }

  // Read the lead's LinkedIn Contact Info and patch any MISSING email/phone onto their record — the second
  // half of both the create → enrich handshake AND Guy's manual "grab their details from LinkedIn". Non-
  // blocking + best-effort. `sig.manual` = Guy explicitly asked, so speak up even on "nothing to add"; on
  // an automatic create we stay silent when there's nothing (the record already exists either way).
  async function enrichLeadContact(sig) {
    try {
      const profileUrl = sig.profileUrl || (chatState && chatState.profile && chatState.profile.profileUrl) || '';
      const ci = await scrapeContactInfo(profileUrl);
      if (!ci.email && !ci.phone) {
        if (sig.manual) appendBubble('sys', 'No contact details were visible on their LinkedIn to add.');
        return;
      }
      const r = await bg({ type: 'WG_LEAD_CONTACT', payload: { leadRecordId: sig.leadRecordId, email: ci.email, phone: ci.phone } });
      const added = (r && r.added) || {};
      const bits = [];
      if (added.phone) bits.push(`phone ${added.phone}`);
      if (added.email) bits.push(`email ${added.email}`);
      if (bits.length) appendBubble('sys', `✓ Added from LinkedIn: ${bits.join(' · ')}.`);
      else if (sig.manual) appendBubble('sys', 'Their LinkedIn contact details are already on the record — nothing to add.');
    } catch (e) {
      console.log('[Wingguy] enrich lead contact failed:', e.message);
      if (sig.manual) appendBubble('sys', "Couldn't read their LinkedIn contact info just now — try again in a moment.");
    }
  }

  // ⚠ SUPERSEDED 2026-06-27 — the functions below (suggestTimes / bookIt / renderBookForm + the
  // FALLBACK_PREFS picker) were the form-based spike. Reply mode is now the chat agent above; these
  // are no longer called (kept temporarily for reference, safe to delete next pass).
  // Slice 2 SPIKE — "Suggest times": check Guy's real calendar and draft the "here are some times"
  // message (the one he sends when a lead asks to meet). Pure reuse of the existing booking endpoints
  // (/api/calendar/availability + /quick-pick-message); NO booking/invite yet (that's the next step).
  // Auto-picks a few slots (Guy's choice); he edits the wording before sending.
  // Mirrors config/wingguyBookingPrefs.js — used only if the backend prefs fetch fails.
  const FALLBACK_PREFS = {
    preferredStart: '10:00', earliestStart: '09:30', lastStart: '16:30',
    slotsToOffer: 3, meetingLengthMins: 30, bufferMins: 0, excludeWeekends: true,
    lunch: { start: '12:00', durationMins: 45, soft: true },
  };
  function hhmmToMin(s) { const m = String(s || '').match(/(\d{1,2}):(\d{2})/); return m ? (+m[1]) * 60 + (+m[2]) : 0; }
  function displayToMin(s) {
    const m = String(s || '').match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
    if (!m) return null;
    let h = (+m[1]) % 12; if (/PM/i.test(m[3])) h += 12;
    return h * 60 + (+m[2]);
  }
  function isWeekendDate(date) {
    const d = new Date(`${date}T12:00:00`);
    const g = d.getDay();
    return g === 0 || g === 6;
  }
  // Pick up to N slots, one per day, honouring the tenant's preferences (preferred start, last start,
  // soft lunch hold, weekends). Soft preference: try the preferred-start floor first, then relax to the
  // earliest-allowed floor to fill any remaining options. Times are the CLIENT's local (the `display`
  // field); timezone-correctness for the lead is already guaranteed server-side.
  function pickSlotsByPrefs(days, prefs) {
    const len = prefs.meetingLengthMins || 30;
    const last = hhmmToMin(prefs.lastStart);
    const lunchStart = hhmmToMin(prefs.lunch && prefs.lunch.start);
    const lunchEnd = lunchStart + ((prefs.lunch && prefs.lunch.durationMins) || 0);
    const eligibleDays = (days || []).filter((d) => !(prefs.excludeWeekends && isWeekendDate(d.date)));
    const ok = (mins, floor) =>
      mins != null && mins >= floor && mins <= last &&
      !(prefs.lunch && prefs.lunch.soft && mins < lunchEnd && (mins + len) > lunchStart); // skip the soft lunch hold
    const gather = (floor, taken) => {
      const out = [];
      for (const d of eligibleDays) {
        if (taken.size >= prefs.slotsToOffer) break; // taken is the shared running total (incl. earlier passes)
        const slot = (d.freeSlots || []).find((s) => ok(displayToMin(s.display), floor) && !taken.has(s.time));
        if (slot) { out.push(slot); taken.add(slot.time); }
      }
      return out;
    };
    const taken = new Set();
    const picks = gather(hhmmToMin(prefs.preferredStart), taken);
    if (picks.length < prefs.slotsToOffer) picks.push(...gather(hhmmToMin(prefs.earliestStart), taken)); // soft fallback
    return picks.slice(0, prefs.slotsToOffer).map((s) => ({ time: s.time, display: s.display, leadDisplay: s.leadDisplay }));
  }

  async function suggestTimes(profile, thread) {
    setBody(`<div class="wingguy-muted">Checking your calendar for open times…</div>`);
    try {
      let prefs = FALLBACK_PREFS;
      try { const p = await bg({ type: 'WG_BOOKING_PREFS' }); if (p && p.prefs) prefs = p.prefs; } catch (_) { /* use fallback */ }

      const leadLocation = profile.location || '';
      const avail = await bg({ type: 'WG_CAL_AVAILABILITY', leadLocation });
      const picks = pickSlotsByPrefs((avail && avail.days) || [], prefs);
      if (!picks.length) {
        setBody(`<div class="wingguy-warn">No open slots match your booking preferences in this window. Switch to "Reply" above to draft a message instead.</div>`);
        return;
      }

      const context = {
        yourName: 'Guy Wilson',
        yourTimezone: avail.yourTimezone,
        leadName: profile.name || '',
        leadLocation,
        leadTimezone: avail.leadTimezone,
      };
      const qp = await bg({ type: 'WG_CAL_QUICKPICK', selectedSlots: picks, context });
      let msg = (qp && qp.message) || '';
      msg = msg.replace(/^\s*READY TO COPY:\s*/i, '').trim(); // strip the portal's copy delimiter

      renderDraftStep(msg, `times · ${picks.length} slots`, {
        onRegenerate: () => suggestTimes(profile, thread),
        onBookIt: () => bookIt(profile, thread),
      });
    } catch (e) {
      renderError(e, () => renderRoute(profile, thread, 'reply'));
    }
  }

  // "Book it": confirm-then-create the calendar invite (the proven Nylas write path). Pre-fills the
  // guest email from the Portal lead record; the human sets/confirms the agreed time, then we create
  // the event server-side and email the guest. NO LinkedIn send is involved — this is the calendar only.
  async function bookIt(profile, thread) {
    setBody(`<div class="wingguy-muted">Looking up ${escapeHtml(profile.name || 'the lead')}…</div>`);
    let email = '';
    try {
      // Guard against the scrambled /in/ACoA… URL (already resolved at source, but never query with it —
      // it's guaranteed to miss); fall back to the name so the email pre-fill still has a chance.
      const u = profile.profileUrl || '';
      const q = (/\/in\/ACoA/i.test(u) ? '' : u) || profile.name || '';
      const r = await bg({ type: 'WG_CAL_LOOKUP', query: q });
      if (r && r.found && r.email) email = r.email;
    } catch (_) { /* manual entry below */ }
    renderBookForm(profile, thread, email);
  }

  function renderBookForm(profile, thread, email) {
    setBody(`
      <div class="wingguy-who">Book a meeting with ${escapeHtml(profile.name || 'this lead')}</div>
      <div class="wingguy-field">
        <label class="wingguy-label">Date &amp; time (your time)</label>
        <input type="datetime-local" id="wg-book-when" class="wingguy-input">
      </div>
      <div class="wingguy-field">
        <label class="wingguy-label">Guest email</label>
        <input type="email" id="wg-book-email" class="wingguy-input" value="${escapeHtml(email || '')}" placeholder="name@company.com">
        ${email ? '<span class="wingguy-muted">Pre-filled from the Portal — change if needed.</span>' : '<span class="wingguy-muted">Not on file — enter the address the invite should go to.</span>'}
      </div>
      <div class="wingguy-muted">Creates the invite on your calendar and emails the guest (30 min, your Zoom room). You're not sending anything on LinkedIn here.</div>
      <div class="wingguy-row">
        <button class="wingguy-primary" id="wg-book-create">Create invite</button>
        <button class="wingguy-secondary" id="wg-book-back">← Back</button>
      </div>
      <div class="wingguy-status" id="wg-book-status"></div>
    `);

    document.getElementById('wg-book-back').addEventListener('click', () => renderRoute(profile, thread, 'reply'));
    const statusEl = document.getElementById('wg-book-status');
    const createBtn = document.getElementById('wg-book-create');
    createBtn.addEventListener('click', async () => {
      const whenVal = document.getElementById('wg-book-when').value;
      const emailVal = (document.getElementById('wg-book-email').value || '').trim();
      if (!whenVal) { statusEl.className = 'wingguy-status wingguy-warn-inline'; statusEl.textContent = 'Pick a date and time first.'; return; }
      if (!emailVal) { statusEl.className = 'wingguy-status wingguy-warn-inline'; statusEl.textContent = 'Enter the guest email — the invite needs somewhere to go.'; return; }
      const startISO = new Date(whenVal).toISOString(); // datetime-local is local time → ISO/UTC
      createBtn.disabled = true;
      statusEl.className = 'wingguy-status';
      statusEl.textContent = 'Creating the invite…';
      try {
        const data = await bg({ type: 'WG_BOOK', payload: { startISO, leadEmail: emailVal, leadName: profile.name || '', leadLinkedIn: profile.profileUrl || '' } });
        statusEl.className = 'wingguy-status wingguy-ok';
        statusEl.innerHTML = `✓ Invite created and sent to <strong>${escapeHtml(emailVal)}</strong> — it's on your calendar.`;
      } catch (e) {
        createBtn.disabled = false;
        statusEl.className = 'wingguy-status wingguy-warn-inline';
        statusEl.textContent = `Couldn't book: ${e.message}`;
      }
    });
  }

  function renderError(e, onBack) {
    setBody(`<div class="wingguy-warn">Draft failed: ${escapeHtml(e.message)}</div>
      <button class="wingguy-secondary" id="wingguy-back">← Back</button>`);
    document.getElementById('wingguy-back')?.addEventListener('click', onBack);
  }

  // The draft view (full-screen): the editable message + Insert/Copy/Regenerate. In thanks mode it
  // also shows the auto-detected template as a pill with a one-tap override to the other templates.
  function renderDraftStep(draft, model, opts = {}) {
    const { onRegenerate, templateId, autoDetected, onPickTemplate, onSuggestTimes, onBookIt } = opts;

    // Pill + override (thanks mode only — templateId present).
    let pillHtml = '';
    if (templateId) {
      const others = (templates || []).filter((t) => t.id !== templateId);
      const overrideBtns = others.map((t) =>
        `<button class="wingguy-pill-alt" data-tpl="${escapeHtml(t.id)}" title="${escapeHtml(t.useWhen || '')}">${escapeHtml(t.label)}</button>`
      ).join('');
      pillHtml = `
        <div class="wingguy-pillbar">
          <span class="wingguy-pill">${escapeHtml(templateLabel(templateId))}${autoDetected ? ' · auto' : ''}</span>
          ${others.length ? `<span class="wingguy-pill-switch">Not right? ${overrideBtns}</span>` : ''}
        </div>`;
    }

    setBody(`
      ${pillHtml}
      <textarea class="wingguy-draft" id="wingguy-draft" rows="12">${escapeHtml(draft)}</textarea>
      <div class="wingguy-tip">Type <strong>/wg</strong> in the message box to open this · then <strong>Insert</strong> drops the message at your cursor</div>
      <div class="wingguy-row">
        <button class="wingguy-primary" id="wingguy-insert">Insert into LinkedIn</button>
        <button class="wingguy-secondary" id="wingguy-copy">Copy</button>
        <button class="wingguy-secondary" id="wingguy-regen">Regenerate</button>
        ${onSuggestTimes ? '<button class="wingguy-secondary" id="wingguy-suggest">📅 Suggest times</button>' : ''}
        ${onBookIt ? '<button class="wingguy-secondary" id="wingguy-bookit">📌 Book it</button>' : ''}
      </div>
      <div class="wingguy-foot">
        <span class="wingguy-muted">${escapeHtml(model)} · you click send</span>
      </div>
      <div class="wingguy-status" id="wingguy-status"></div>
    `);

    const statusEl = document.getElementById('wingguy-status');
    const getText = () => document.getElementById('wingguy-draft').value;

    // Template override buttons.
    document.querySelectorAll('.wingguy-pill-alt').forEach((b) => {
      b.addEventListener('click', () => onPickTemplate && onPickTemplate(b.getAttribute('data-tpl')));
    });

    const insertBtn = document.getElementById('wingguy-insert');
    // Panel closed mid-flight → nothing rendered, nothing to wire (same guard as renderChatShell).
    if (!insertBtn) return;
    // Don't let the button steal focus from the message box (so the cursor stays where it belongs).
    insertBtn.addEventListener('mousedown', (e) => e.preventDefault());
    insertBtn.addEventListener('click', async () => {
      // Learn-from-my-edit: stash the AI's original draft (no profile in scope here — the send
      // capture pairs by freshness alone).
      stashGeneratedDraft(draft, null);
      const res = await insertIntoComposer(getText());
      if (res.ok) {
        // AI-Blaze behaviour: drop it in the box and get out of the way so they can edit + send.
        closePanel();
        return;
      }
      const msg = res.reason === 'verify-failed'
        ? 'Found the box but the text didn\'t take. Click inside the message box (cursor blinking in it), then Insert — or use Copy. (Send me the diagnostic below if it persists.)'
        : 'Click inside LinkedIn\'s message box first (so the cursor is blinking in it), then click Insert — or use Copy. (Send me the diagnostic below if it persists.)';
      statusEl.className = 'wingguy-status wingguy-warn-inline';
      statusEl.innerHTML = `${escapeHtml(msg)}<br><button id="wingguy-diag" class="wingguy-secondary" style="margin-top:6px;">📋 Copy diagnostic for Wingguy</button>`;
      document.getElementById('wingguy-diag').addEventListener('click', async (ev) => {
        const btn = ev.currentTarget;
        try {
          await navigator.clipboard.writeText(buildDiagnosticText());
          btn.textContent = '✓ Copied — now paste it to me in the chat';
        } catch (_) {
          console.log(buildDiagnosticText());
          btn.textContent = 'Clipboard blocked — see F12 → Console instead';
        }
      });
    });

    document.getElementById('wingguy-copy').addEventListener('click', async () => {
      stashGeneratedDraft(draft, null);
      const ok = await copyDraft(getText());
      if (ok) {
        statusEl.textContent = '✓ Copied — click in the message box and paste (Ctrl+V). Line breaks preserved.';
        statusEl.className = 'wingguy-status wingguy-ok';
      } else {
        statusEl.textContent = 'Copy blocked by the browser — select the text and copy manually.';
        statusEl.className = 'wingguy-status wingguy-warn-inline';
      }
    });

    document.getElementById('wingguy-regen').addEventListener('click', onRegenerate);
    if (onSuggestTimes) document.getElementById('wingguy-suggest').addEventListener('click', onSuggestTimes);
    if (onBookIt) document.getElementById('wingguy-bookit').addEventListener('click', onBookIt);
  }

  // ---- lifecycle / SPA navigation ------------------------------------------
  function refresh() {
    if (shouldShowLauncher()) injectLauncher();
    else removeLauncher();
  }

  // Lighter sync for the polling tick: keep the launcher in step with message bubbles that open/close
  // without a URL change — but never tear it down (or close the panel) while the panel is open.
  function syncLauncher() {
    if (shouldShowLauncher()) injectLauncher();
    else if (!document.getElementById(OVERLAY_ID)) removeLauncher();
  }

  function watchSpaNavigation() {
    setInterval(() => {
      if (topLocation().href !== currentUrl) {   // top URL: a BPR frame's own /preload/ URL never changes
        currentUrl = topLocation().href;
        closePanel();
        // small delay so the new profile DOM settles
        setTimeout(refresh, 600);
      } else {
        syncLauncher(); // catch floating message bubbles opening/closing (no navigation)
      }
    }, 1000);
    window.addEventListener('popstate', () => setTimeout(refresh, 600));
  }

  function onKeydown(e) {
    if (e.key === 'Escape' && document.getElementById(OVERLAY_ID)) closePanel();
  }

  function init() {
    // Ask for landmark corrections BEFORE anything reads the page. Not awaited: a slow or dead
    // server must never delay the launcher appearing, and every read falls back to the shipped
    // defaults until (and unless) the corrections land.
    loadRemoteSelectors().catch(() => {});
    refresh();
    watchSpaNavigation();
    // Remember the last editable the user focused (so Insert can target the message box even though
    // they then click the Wingguy panel). focusin is composed, so it fires for open shadow roots too.
    document.addEventListener('focusin', trackFocus, true);
    // Typed trigger (/wg etc.) inside the composer — composed keyup crosses open shadow boundaries.
    document.addEventListener('keyup', onComposerKeyup, true);
    // Keystroke buffer feeding the unreadable-composer fallback (closed shadow roots).
    document.addEventListener('keydown', onKeydownBuffer, true);
    document.addEventListener('keydown', onKeydown, true);
    // On-Send capture: detect the send button click (and Enter-to-send) → snapshot thread to the Portal.
    document.addEventListener('click', onSendClick, true);
    document.addEventListener('keydown', onSendKeydown, true);
    console.log('[Wingguy] content script ready (type /wg in the message box, or click the launcher)');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
