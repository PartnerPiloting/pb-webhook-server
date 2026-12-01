#!/usr/bin/env node
/**
 * Does OVH's order page still match the steps clients are given?
 *
 *   node scripts/check-supplier-screens.js            look, and tell the server (which emails Guy on a change)
 *   node scripts/check-supplier-screens.js --dry      look and print only
 *
 * The steps on knowaguy.com.au/your-machine and in the playbook topic YOUR LINKED HELPER MACHINE
 * name OVH's own buttons and headings ("No commitment", "Asia/Oceania", "Continue order") and warn
 * that the page starts on a 12-month commitment. OVH can change any of that without telling anyone,
 * and a step that names a button that has moved is worse than no step. What to look for is in
 * content/machine-suppliers.json (ovh.screen).
 *
 * The page is drawn in the browser, so the server cannot read it - this opens it in the Chrome
 * already on this computer (headless, its own throwaway profile, nothing installed) and reads the
 * finished page. It only LOOKS: it clicks nothing and orders nothing.
 *
 * It reports to the live server (POST /api/cron/supplier-watch/screens), which remembers the last
 * finding and emails Guy only when it changes. PB_WEBHOOK_SECRET comes from .env in the folder it is
 * run from. Runs weekly as a scheduled task on Guy's computer; the stock and prices are watched
 * hourly by the server itself (services/supplierWatch.js).
 *
 * Only public pages: Binary Lane's and Vultr's order screens are behind a login, so the check for
 * those is the next client who walks them.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const suppliers = require('../content/machine-suppliers.json');

const DRY = process.argv.includes('--dry');
const SERVER = (process.env.SUPPLIER_WATCH_SERVER || 'https://pb-webhook-server.onrender.com').replace(/\/$/, '');

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

/** The finished page as plain text, or null with the reason. */
function readPage(url) {
  const chrome = findChrome();
  if (!chrome) return { text: null, why: 'no Chrome or Edge found on this computer' };
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-screen-check-'));
  try {
    const r = spawnSync(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', `--user-data-dir=${profile}`, '--virtual-time-budget=30000', '--dump-dom', url],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000 });
    if (r.error) return { text: null, why: r.error.message };
    const html = r.stdout || '';
    if (html.length < 50000) return { text: null, why: `the page came back nearly empty (${html.length} characters)` };
    const text = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&#x27;|&#39;/g, "'").replace(/\s+/g, ' ');
    return { text, why: null };
  } finally {
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) { /* a locked profile folder is not a finding */ }
  }
}

const count = (text, needle) => text.split(needle).length - 1;

/** Everything on the page that no longer matches the steps. Empty = the steps still hold. */
function findProblems(text, screen) {
  const problems = [];
  const missing = screen.mustShow.filter((w) => !text.includes(w));
  // A page that shows almost none of it did not load properly - say that, not eighteen separate things.
  if (missing.length > screen.mustShow.length / 2) return [`OVH's order page did not show what was expected at all (${missing.length} of ${screen.mustShow.length} things missing) - it may have been redesigned, or it did not load.`];
  for (const w of missing) problems.push(`"${w}" is no longer on OVH's order page.`);

  // Which commitment the page starts on: the chosen one is named twice - once as a choice, once in
  // the order box on the right. The steps warn that it starts on 12 months.
  if (text.includes('No commitment') && text.includes(screen.defaultCommitment)) {
    const none = count(text, 'No commitment'); const def = count(text, screen.defaultCommitment);
    if (none >= 2 && def < 2) problems.push(`OVH's order page now STARTS on "No commitment" (it used to start on ${screen.defaultCommitment}). Step 2's warning is out of date.`);
    else if (def < 2) problems.push(`OVH's order page no longer starts on ${screen.defaultCommitment} - check which commitment is chosen when the page opens, and step 2.`);
  }
  if (text.includes('Asia Pacific (Australia - Sydney)') && !/Available now/.test(text)) problems.push('No location on OVH\'s order page says "Available now" - the picture and wording in step 3 may not match.');
  return problems;
}

async function report(problems) {
  const secret = (process.env.PB_WEBHOOK_SECRET || '').trim();
  if (!secret) throw new Error('PB_WEBHOOK_SECRET is not set - run this from the folder that holds .env');
  const res = await fetch(`${SERVER}/api/cron/supplier-watch/screens`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` }, body: JSON.stringify({ problems }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`server said ${res.status}: ${body.slice(0, 200)}`);
  return JSON.parse(body);
}

async function main() {
  try { require('dotenv').config(); } catch (_) { /* the secret may already be in the environment */ }
  const { ovh } = suppliers;
  const page = readPage(ovh.orderPage);
  const problems = page.text ? findProblems(page.text, ovh.screen) : [`OVH's order page could not be read: ${page.why}.`];
  console.log(problems.length ? `OVH order page - ${problems.length} thing(s) to look at:\n- ${problems.join('\n- ')}` : 'OVH order page - matches the steps.');
  if (DRY) return;
  const r = await report(problems);
  console.log(r.emailed ? 'Reported. Guy has been emailed (the finding changed).' : 'Reported. Same as last time - no email.');
}

if (require.main === module) main().catch((e) => { console.error(`check-supplier-screens: ${e.message}`); process.exit(1); });

module.exports = { findProblems, readPage };
