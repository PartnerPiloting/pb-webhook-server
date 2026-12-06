/**
 * Ensure a defined set of Airtable fields exists across ALL client bases,
 * the CLIENT TEMPLATE, and the master Clients base.
 *
 * This is the standard, reusable field-rollout tool. To roll out a new field
 * in future, just add it to LEADS_FIELDS (per-client Leads tables) or
 * MASTER_FIELDS (the master Clients table) below and re-run. It is IDEMPOTENT
 * — every base is checked and any field that already exists is skipped, so it
 * is safe to run repeatedly.
 *
 * ⚠ THE TEMPLATE IS A DEFAULT TARGET. New clients are duplicated from
 * "My Leads - Client Template" (app6W6k9GiDlJktvt), which lives OUTSIDE the
 * master Clients base, so a field missed there is silently absent for every
 * future client (validated writes drop unknown fields). This script always
 * includes the template unless you pass --skip-template. Do not remove that
 * default — it is the whole point (see memory: feedback_airtable_field_rollout_includes_template).
 *
 * Usage:
 *   node scripts/ensure-client-fields.js --audit       # compare template vs all clients, list drift (read-only)
 *   node scripts/ensure-client-fields.js --dry-run     # report what's missing, change nothing
 *   node scripts/ensure-client-fields.js               # apply to all clients + template + master
 *   node scripts/ensure-client-fields.js --client=Guy-Wilson   # one client only (still + template/master unless skipped)
 *   node scripts/ensure-client-fields.js --skip-template       # clients + master only
 *   node scripts/ensure-client-fields.js --skip-master         # leads tables only (clients + template)
 *   node scripts/ensure-client-fields.js --master-only         # master Clients table only
 *
 * Prerequisites (server environment — run via Render one-off job, not locally):
 *   - AIRTABLE_API_KEY (with schema/metadata write permission)
 *   - MASTER_CLIENTS_BASE_ID
 *   - CLIENT_TEMPLATE_BASE_ID (base id of "My Leads - Client Template" — Guy owns this value;
 *       the token must also have access to that base, or template steps 403)
 */

require('dotenv').config();
const Airtable = require('airtable');

// ============================================
// CONFIGURATION
// ============================================

// Template base ID comes from the env var (Guy owns the source of truth). Falls back to the
// previously-hardcoded id only if the env var is unset (which would likely 403 — that's the signal to set it).
// Fallback corrected 2026-07-23: the old fallback ('app6W6k9GiDUlktvt') was a TYPO'd id — Airtable
// reports a nonexistent base as 403 "not authorized", so template runs failed looking like a
// permissions problem. Prod sets CLIENT_TEMPLATE_BASE_ID (correct value) so prod runs were fine;
// the fallback only bit env-less runs. Two STALE bases share the template's name — never use
// appl1yvqhaWHKEtlN or appIvp0Ieuuc6bLJq.
const TEMPLATE_BASE_ID = process.env.CLIENT_TEMPLATE_BASE_ID || 'app6W6k9GiDlJktvt';
const MASTER_TABLE = 'Clients';               // matches constants/airtableUnifiedConstants MASTER_TABLES.CLIENTS
const LEADS_TABLE = 'Leads';                  // CLIENT_TABLES.LEADS
const BASE_ID_FIELD = 'Airtable Base ID';
const CLIENT_ID_FIELD = 'Client ID';

// Fields to ensure on every client Leads table AND the template's Leads table.
const LEADS_FIELDS = [
  {
    name: 'Thanks Status',
    type: 'singleSelect',
    description: 'Connection-follow-up worklist ("Thanks for Connecting") state. Blank = Outstanding (connected, in window, not yet decided). Messaged = personally reached out. Skipped = left to the LinkedIn Helper automated sequence (incl. auto-resolved by the LH message-sent webhook). Added 2026-06-20. NOTE: bases provisioned 2026-06-20 got a "Let go" choice instead of "Skipped"; the app now writes "Skipped" (auto-created via typecast) and treats legacy "Let go" as "Skipped" — the stale choice can be removed by hand. New bases get "Skipped" from the start.',
    options: {
      choices: [
        { name: 'Messaged', color: 'greenLight2' },
        { name: 'Skipped', color: 'grayLight2' }
      ]
    }
  },
  {
    name: 'Alt Emails',
    type: 'multilineText',
    description: "Secondary / 'also known as' emails for this person (e.g. business email used to book vs the personal email on LinkedIn). Newline-separated, lowercase. Read as a fallback by findLeadByEmail; auto-populated by the email self-healing write-back (services/inboundEmailService.js learnEmailForLead). Added 2026-06-17 for email-identity hardening; template backfilled 2026-06-20."
  },
  {
    name: 'Reconnect On',
    type: 'date',
    description: "Engine-written follow-up reconnect date (the 'ping them ~this date' promise). The follow-up sweep (wingguy_followup_sweep) surfaces the lead at DEFERRAL DUE tier once this arrives, and parks them from cadence nudges until then. Written by wingguy_set_reconnect on propose-then-confirm — not hand-typed. NOT the legacy Follow-Up Date. Added 2026-07-23; all client bases + template backfilled same day.",
    options: { dateFormat: { name: 'iso', format: 'YYYY-MM-DD' } }
  },
  {
    name: 'Campaign',
    type: 'singleLineText',
    description: 'The Linked Helper campaign this person came from (services/leadCampaign.js). Filled in by itself, with the campaign NAME, for every lead Linked Helper sends - and then the client cannot change it, because scoring reads the same campaign off Raw Profile Data. Blank = no campaign sent them (added by hand, or by Reconnect); the client may then choose one of their own campaigns from a list on the lead in the portal. Lead Search filters on it, "No campaign" included. Plain text, not a select: campaign names come and go on the machine, and an unknown select choice would make Airtable refuse the whole lead. Existing leads are filled by scripts/backfill-lead-campaign.js, one client at a time. Added 2026-11-23 (Roland Illyes).'
  },
  {
    name: 'Cease FUP At',
    type: 'dateTime',
    description: "Engine-written timestamp of the moment Cease FUP was set (wingguy_cease_followups). The waiver line: a reply the lead was owed BEFORE this moment is considered deliberately let go and stops surfacing in follow-ups; an inbound NEWER than this still surfaces (a reply is a reply). Cleared when the lead is re-opened. Blank on leads ceased before the rollout = legacy always-surface behavior. Added 2026-07-28.",
    options: { dateFormat: { name: 'iso', format: 'YYYY-MM-DD' }, timeFormat: { name: '24hour', format: 'HH:mm' }, timeZone: 'utc' }
  },
  // --- Reconnect: the conversation score (services/conversationScore.js -> services/reconnectLeads.js).
  // Written by the system only; added 2026-10-05. See docs/RECONNECT-BUILD-PLAN.md.
  {
    name: 'Conversation Score',
    type: 'number',
    description: 'Reconnect: 1-5, how worth writing to this person is, from an AI read of how their old LinkedIn conversation ended, judged against who the client is looking for. Separate from AI Score (the profile score). Written by services/reconnectLeads.js.',
    options: { precision: 0 }
  },
  {
    name: 'Conversation Ending',
    type: 'singleSelect',
    description: 'Reconnect: how the old LinkedIn conversation ended. The same fixed list for every client. Written by services/reconnectLeads.js.',
    options: { choices: [{ name: 'Left something open', color: 'greenLight2' }, { name: 'Stalled after interest', color: 'tealLight2' }, { name: 'Answered, then dropped', color: 'cyanLight2' }, { name: 'Not now', color: 'yellowLight2' }, { name: 'Closed politely', color: 'grayLight2' }, { name: 'Declined', color: 'redLight2' }, { name: 'Their pitch', color: 'orangeLight2' }, { name: 'Moved to a call or email', color: 'blueLight2' }, { name: 'Other', color: 'grayLight1' }] }
  },
  {
    name: 'Conversation Why',
    type: 'singleLineText',
    description: 'Reconnect: one line on why the conversation got the score it did. Written by services/reconnectLeads.js.'
  },
  {
    name: 'Pick Up On',
    type: 'singleLineText',
    description: 'Reconnect: the specific thing from the old conversation a new message could pick up, in their terms. Blank when there is none. Written by services/reconnectLeads.js.'
  },
  {
    name: 'Conversation Scored At',
    type: 'dateTime',
    description: 'Reconnect: when the conversation was last read and scored. Written by services/reconnectLeads.js.',
    options: { dateFormat: { name: 'iso', format: 'YYYY-MM-DD' }, timeFormat: { name: '24hour', format: 'HH:mm' }, timeZone: 'utc' }
  }
];

// Fields to ensure on the master Clients base's Clients table (per-client config).
const MASTER_FIELDS = [
  // 'Concierge Onboarding' (checkbox) was added 2026-09-16 for a portal button that was removed
  // the same day - the run sheet (scripts/run-sheet.js) replaced it. The field still exists on
  // the master table, unused; delete it by hand when convenient. Not re-created here.
  {
    name: 'LH Account Email',
    type: 'email',
    description: "The email the client's LinkedIn account is logged in with - what Linked Helper stamps as my_email on every webhook payload. Often NOT the business email (Ashley, Owen, Szymon). The LH sender guard (routes/webhookHandlers.js) compares each incoming batch against THIS first, falling back to Client Email Address when blank; a mismatch = another person's Linked Helper is posting into this client's base (the Rish incident, 2026-07-18) and fires the \"LH webhook sender mismatch\" alert. Fill it from the alert email's \"Actual sender\" line when the sender is the client themselves. Also matched as an attendee email on the onboarding board. Added 2026-09-11."
  },
  {
    name: 'Anthropic Key Added At',
    type: 'dateTime',
    description: 'When the client\'s BYO Anthropic key was last saved (portal "Your Claude key" section or a re-check that passed). Written by clientService.updateClientAnthropicKey; shown masked on the setup page. Blank on keys pasted into Airtable by hand before this rollout. Added 2026-08-28 (Julian\'s key-ran-out session).',
    options: { dateFormat: { name: 'iso', format: 'YYYY-MM-DD' }, timeFormat: { name: '24hour', format: 'HH:mm' }, timeZone: 'utc' }
  },
  {
    name: 'Anthropic Key Failing Since',
    type: 'dateTime',
    description: 'First moment the client\'s stored Anthropic key was rejected mid-flight (revoked, or account out of credit / over its spend limit). Stamped fire-and-forget by clientService.noteClientKeyFailure from the drafting error path; drives the red "your key stopped working" banner on the setup page. Cleared whenever a key is saved or re-checked good. Blank = no standing failure. Added 2026-08-28.',
    options: { dateFormat: { name: 'iso', format: 'YYYY-MM-DD' }, timeFormat: { name: '24hour', format: 'HH:mm' }, timeZone: 'utc' }
  },
  {
    name: 'Anthropic Key Fail Reason',
    type: 'singleLineText',
    description: 'Why the stored Anthropic key is failing: "revoked" (invalid/revoked key) or "billing" (credit/spend limit). Written beside Anthropic Key Failing Since; cleared with it. Added 2026-08-28.'
  },
  {
    name: 'Stripe Customer ID',
    type: 'singleLineText',
    description: 'The client\'s Stripe customer id (cus_...). When set, billing lookups (portal Billing page, entitlement) address Stripe by this id instead of guessing by email - the join key between the Clients table and Stripe. Written by the Stripe checkout webhook for new signups; backfilled by hand for existing members during the PMPro cutover (stage 6). Added 2026-08-25 (Stripe cutover stage 2).'
  },
  {
    name: 'Stripe Subscription ID',
    type: 'singleLineText',
    description: 'The client\'s Stripe subscription id (sub_...). Captured automatically by the entitlement webhook when subscription events arrive for a client whose Stripe Customer ID is on the row; backfilled by hand during the stage 6 member migration. Added 2026-08-26 (Stripe cutover stage 2b).'
  },
  {
    name: 'Billing Source',
    type: 'singleSelect',
    description: 'Who manages this client\'s billing and Status: pmpro = the WordPress/PMPro daily sync (legacy; BLANK also means this until the backfill); stripe = the Stripe entitlement webhook (new-era clients); complimentary = free by Guy\'s decision - BOTH automated writers walk past them and their access is whatever Guy set by hand. Complimentary clients do not count toward referral introductions. Added 2026-08-26 (Stripe cutover stage 2b).',
    options: {
      choices: [
        { name: 'pmpro', color: 'grayBright' },
        { name: 'stripe', color: 'purpleBright' },
        { name: 'complimentary', color: 'greenBright' }
      ]
    }
  },
  {
    name: 'Billing Email',
    type: 'singleLineText',
    description: 'Where this client\'s monthly GST tax invoice PDF is emailed after each Stripe payment (services/invoiceEmailService.js). One or more addresses separated by commas, e.g. "owner@firm.com, accounts@firm.com" - lets a bookkeeper get proper tax invoices without the client\'s portal link. Blank = Client Email Address. Added 2026-10-16 (Paul Faix / Fortix wanted invoices at accounts@fortix.com.au).'
  },
  {
    name: 'Email Series Start Date',
    type: 'date',
    description: 'When the client email series (22 emails - twice a week for 1-15, then weekly; order in config/onePagerSeriesManifest.js) starts for this client. Per-client choice, set during onboarding; the convention is the END of onboarding (the Linked Helper launch session), so the drip takes over the drumbeat when the weekly sessions stop and fills the collection quiet zone. Blank = series not started. The drip engine (not yet built) sends nothing before this date. Added 2026-08-23.',
    options: { dateFormat: { name: 'iso', format: 'YYYY-MM-DD' } }
  },
  {
    name: 'Email Unsubscribe Token',
    type: 'singleLineText',
    description: 'Unguessable per-client token behind the unsubscribe link in every weekly email from Guy (the client touch planner, docs/CLIENT-TOUCH-PLANNER.md). The link is /series/unsubscribe?t=<token>; the route (routes/marketingRoutes.js) ticks Series Unsubscribed on this row, and the planner then sends nothing. Minted at join (joinProvisioningService stepMintToken) and backfilled by scripts/fill-client-unsub-tokens.js; never typed by hand, never reused. Added 2026-10-22.'
  },
  {
    name: 'Touch Note',
    type: 'multilineText',
    description: "The client note the weekly client touch planner writes to this person by (docs/CLIENT-TOUCH-PLANNER.md, \"How to write to each person\"): the frame per topic (teach or recognise), the length they want (full or short), what to include or avoid, and their own discovery-calls-a-week number once they say it. Lasting things only - where they are right now is read live every Monday. Guy keeps it; a \"why not\" about the person on the Monday screen appends to it. Read by clientService as touchNote. Added 2026-10-22."
  },
  {
    name: 'Connection Lookback Days',
    type: 'number',
    description: 'Thanks-for-Connecting worklist: only connections from the last N days appear in the Outstanding queue. Set to roughly match this client\'s Linked Helper follow-up window. Empty is treated as 14 by the app. Added 2026-06-20.',
    options: { precision: 0 }
  },
  {
    name: 'Thanks for Connecting',
    type: 'singleSelect',
    description: 'Per-client feature switch: show the "Thanks for Connecting" worklist tab in the portal for this client when set to Yes. Blank/No = hidden (default). Roll out client-by-client by flipping to Yes. Added 2026-06-20.',
    options: {
      choices: [
        { name: 'Yes', color: 'greenBright' },
        { name: 'No', color: 'grayBright' }
      ]
    }
  },
  {
    name: 'Top Scoring Leads',
    type: 'singleSelect',
    description: 'Per-client switch for the Top Scoring Leads portal tab. BLANK or Yes = shown (every client before this field existed keeps it). No = hidden. New clients are provisioned with No (Guy, 2026-09-25): the method is now the one connect campaign + Thanks for Connecting. Flip to Yes for a client waking up their existing network or with a narrow audience. Added 2026-09-25.',
    options: {
      choices: [
        { name: 'Yes', color: 'greenBright' },
        { name: 'No', color: 'grayBright' }
      ]
    }
  },
  {
    name: 'Today Layout',
    type: 'singleSelect',
    description: 'Per-client switch for the three-tab portal (Today / Leads / Setup and help). Yes = the client sees ONE working page (replies waiting on them, new connections to welcome, conversations worth picking up again - each folded with a count) plus Leads and Setup and help. Blank/No = the old row of tabs. Owen Pyrah\'s suggestion, 7 Oct 2026. Roll out one client at a time; flip back to No to restore the old tabs.',
    options: {
      choices: [
        { name: 'Yes', color: 'greenBright' },
        { name: 'No', color: 'grayBright' }
      ]
    }
  },
  {
    name: 'Followup Brief',
    type: 'singleSelect',
    description: 'Per-client switch for the overnight PREPARED follow-up brief (services/wingguyFollowupBrief.js): Yes = the nightly cron prepares this client\'s brief (sweep + read their threads + triage + pre-write reply drafts, stored for instant serving in their Wingguy chat). Blank/No = not prepared automatically (they can still trigger it on demand in chat). Opt-in by design. Added 2026-07-23.',
    options: {
      choices: [
        { name: 'Yes', color: 'greenBright' },
        { name: 'No', color: 'grayBright' }
      ]
    }
  },
  {
    name: 'Transcript Provider',
    type: 'singleSelect',
    description: 'Which capture tool feeds this client\'s meeting transcripts into the store (services/transcriptProvider.js seam). Blank = Fathom (every existing client, unchanged). Granola = the client\'s Granola note-taker pushes via webhook (needs Granola API Key + Granola Webhook Secret below, Granola Business plan). Fireflies = the client\'s Fireflies account pushes via webhook (needs Fireflies API Key + Fireflies Webhook Secret below, paid Fireflies plan; added 2026-08-13 — on the LIVE master base add this choice by hand, the script skips existing fields). Zoom = reserved for Zoom My Notes once its public API ships (until then it means transcripts arrive via the manual import door). Added 2026-07-29.',
    options: {
      choices: [
        { name: 'Fathom', color: 'blueBright' },
        { name: 'Granola', color: 'greenBright' },
        { name: 'Fireflies', color: 'orangeBright' },
        { name: 'Zoom', color: 'cyanBright' }
      ]
    }
  },
  {
    name: 'Granola API Key',
    type: 'singleLineText',
    description: 'The client\'s own Granola API key (grn_...), created by them in Granola (Business plan). Used to fetch their notes + transcripts when their Granola webhook fires, and to register that webhook (scripts/register-granola-webhook.js). Plaintext-at-rest like the other credential fields in this base. Added 2026-07-29.'
  },
  {
    name: 'Granola Webhook Secret',
    type: 'singleLineText',
    description: 'Signing secret for this client\'s Granola webhook registration — returned ONCE by scripts/register-granola-webhook.js; paste it here immediately. The webhook route (/webhooks/granola/<Client ID>) verifies every delivery against THIS value and rejects all traffic while it\'s blank, so the Granola pipe is not live until this is set. Added 2026-07-29.'
  },
  {
    name: 'Fireflies API Key',
    type: 'singleLineText',
    description: 'The client\'s own Fireflies API key, copied by them from Fireflies Settings -> Developer settings (paid plan recommended: free-tier API sentence access is not guaranteed). Used to fetch their transcripts over GraphQL when their Fireflies webhook fires. Plaintext-at-rest like the other credential fields in this base. Added 2026-08-13.'
  },
  {
    name: 'Fireflies Webhook Secret',
    type: 'singleLineText',
    description: 'Signing secret for this client\'s Fireflies webhook — the client sets it themselves in Fireflies Settings -> Developer settings (16-32 chars) in the same screen where they paste our webhook URL (/webhooks/fireflies/<Client ID>); copy the same value here. The route verifies every delivery\'s x-hub-signature against THIS value and rejects all traffic while it\'s blank, so the Fireflies pipe is not live until both sides hold it. Added 2026-08-13.'
  },
  {
    name: 'Capture Mode',
    type: 'singleSelect',
    description: 'Capture security gate (services/capturePolicyStore.js). Blank or Open = every recording the client\'s transcript provider produces is fetched and filed (behaviour before this field existed). Leads Only = a transcript is fetched ONLY when someone on the call is already one of the client\'s leads; anything else is declined statelessly - never fetched, never stored, not even the title. Kills new-prospect impromptu capture for that client by design (miss beats leak), so leave blank for normal networking clients. Added 2026-08-07.',
    options: {
      choices: [
        { name: 'Open', color: 'grayBright' },
        { name: 'Leads Only', color: 'redBright' }
      ]
    }
  },
  {
    name: 'Capture Hold Minutes',
    type: 'number',
    description: 'Capture holding window in minutes (services/capturePolicyStore.js). Blank or 0 = transcripts are fetched and filed as soon as the provider announces them (behaviour before this field existed). N > 0 = the capture sits in a visible queue for N minutes with only its metadata held - the words are not fetched until release. The client can veto or release-now through chat. E.g. Ashley 240. Added 2026-08-07.',
    options: { precision: 0 }
  },
  {
    name: 'Anthropic API Key',
    type: 'singleLineText',
    description: 'Client\'s own (BYO) Anthropic API key. When present, Wingguy runs THIS client\'s server-side work (nightly follow-up brief, and the Chrome extension\'s drafting) on their key + their spend cap, not the platform key. Resolution order: request header -> this stored key -> platform key. Falls back to platform ONLY when absent; a FAILING key here (revoked/capped) must surface, not silently fall through. Client sets a spend cap + can revoke instantly (Anthropic Console), so worst-case cost is a number they chose. Plaintext-at-rest like the portal tokens in this base. Added 2026-07-24.'
  },
  {
    name: 'Extension Folder Provider',
    type: 'singleSelect',
    description: 'Which cloud holds this client\'s Wingguy extension update folder (scripts/ship-extension.js pushes every ship into it). gdrive = a Google Drive folder shared to Guy as Editor. onedrive = a OneDrive folder - the client\'s own (work or personal, shared to Guy with edit rights) or a Guy-owned folder shared out where that works. Blank = no update folder yet; the client is on hand-delivered updates. A personal-OneDrive share can NEVER sync into a client\'s Microsoft 365 work account, which is why M365 clients own their folder and share it inward. Added 2026-08-20.',
    options: {
      choices: [
        { name: 'gdrive', color: 'greenBright' },
        { name: 'onedrive', color: 'blueBright' }
      ]
    }
  },
  {
    name: 'Extension Folder Ref',
    type: 'singleLineText',
    description: 'The update folder itself, captured once at the extension onboarding step: for gdrive the folder ID out of the folder\'s drive.google.com URL; for onedrive the folder\'s share link. scripts/ship-extension.js resolves it, uploads the build, and verifies the folder\'s manifest version after every push. Added 2026-08-20.'
  },
  // Linked Helper machine self-registration (routes/linkedHelperMachineRoutes.js). The machine's
  // watchdog reports every 5 minutes and the route writes these itself - never typed by hand.
  {
    name: 'Machine Report Secret',
    type: 'singleLineText',
    description: 'Shared secret the client\'s Linked Helper machine sends (x-lh-machine-secret header) with every watchdog status report to /webhooks/lh-machine/<Client ID>. Minted by Guy at build time (any 24+ random chars), the same value goes into the machine\'s /etc/linked-helper-machine.conf as REPORT_SECRET (setup-ubuntu-vps.sh takes REPORT_URL + REPORT_SECRET). Blank = every report for this client is rejected. Plaintext-at-rest like the other webhook secrets here. Added 2026-09-10.'
  },
  {
    name: 'LH Account ID',
    type: 'singleLineText',
    description: 'The client\'s Linked Helper account number (e.g. 585942) - the number in the instance window title and in --start-account-id. Written by the machine\'s own status report (routes/linkedHelperMachineRoutes.js); a nuisance to re-derive by hand, so never blank it. Added 2026-09-10.'
  },
  {
    name: 'Machine Address',
    type: 'singleLineText',
    description: 'Hostname + public IP of the client\'s Linked Helper machine, as the machine reports it (e.g. "linkedinhelper 112.213.37.4"). Written by the status report. Added 2026-09-10.'
  },
  {
    name: 'Machine Tailscale',
    type: 'singleLineText',
    description: 'Tailnet name + 100.x address of the client\'s Linked Helper machine (e.g. "lh-rick-wong 100.72.251.51") - how Guy reaches it over Remote Desktop. Written by the status report. Added 2026-09-10.'
  },
  {
    name: 'Machine Status',
    type: 'singleLineText',
    description: 'One line from the machine\'s latest watchdog report: runner state | LinkedIn state | LH version | launcher | disk % | what the watchdog did this cycle. Written every 5 minutes by routes/linkedHelperMachineRoutes.js. Added 2026-09-10.'
  },
  {
    name: 'Machine Last Seen',
    type: 'dateTime',
    description: 'When the client\'s Linked Helper machine last reported in (every 5 minutes while alive). Stale = the machine is down, asleep, or its reporting is unset - the fleet health signal, readable from Airtable without remoting in. Added 2026-09-10.',
    options: { timeZone: 'Australia/Brisbane', dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' } }
  },
  {
    name: 'Machine Last Backup',
    type: 'dateTime',
    description: 'When a Linked Helper backup last actually REACHED Google Drive - not when the job last ran. Carried on the machine\'s 5-minute watchdog report and watched daily by services/lhBackupWatch.js, which emails Guy when any machine passes two days. Added 2026-09-19 after every machine went unbacked from 8 to 19 Sep 2026 without anything noticing.',
    options: { timeZone: 'Australia/Brisbane', dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' } }
  },
  {
    name: 'LinkedIn Last Signed In',
    type: 'dateTime',
    description: 'When the client\'s Linked Helper machine last reported LinkedIn as signed in. Stamped on every 5-minute watchdog report that reads ok (routes/linkedHelperMachineRoutes.js). Blank = the machine has never been signed in, so a LinkedIn login page there is not news and never alerts. Added 2026-10-08 after Rick Wong sat signed out for two days with nobody told.',
    options: { timeZone: 'Australia/Brisbane', dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' } }
  },
  {
    name: 'Machine Silent Alerted',
    type: 'dateTime',
    description: 'When Guy was emailed that this Linked Helper machine has stopped reporting in for over an hour (switched off, frozen or cut off) - services/lhSilentWatch.js, checked every 15 minutes on the server. Set once per episode so the alert never repeats; cleared by the machine\'s next report, which also sends an all-clear. Added 2026-12-07 after a new machine went dark for two days unnoticed.',
    options: { timeZone: 'Australia/Brisbane', dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' } }
  },
  {
    name: 'LinkedIn Sign-Out Alerted',
    type: 'dateTime',
    description: 'When the coach was emailed that this machine has been signed out of LinkedIn (or restricted, or challenged) for over an hour - services/lhSignoutWatch.js. Set once per episode so the alert never repeats; cleared by the next report that reads signed in, which also sends the coach an all-clear. While set, the machine shows on the coach\'s Machine check (queue and Follow-Ups). Added 2026-10-08.',
    options: { timeZone: 'Australia/Brisbane', dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' } }
  },
  {
    name: 'LH First Action',
    type: 'dateTime',
    description: 'The first campaign action Linked Helper ever recorded on this client\'s machine, read from its database by the 5-minute watchdog report. The 14-day trial starts here, so services/lhCampaignWatch.js warns five days before day 14. Added 2026-10-08.',
    options: { timeZone: 'Australia/Brisbane', dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' } }
  },
  {
    name: 'Last Invite Sent',
    type: 'dateTime',
    description: 'When this client\'s campaign last actually sent a connection invitation, from the machine\'s own database (5-minute watchdog report). Four days with none = the campaign has gone quiet, and services/lhCampaignWatch.js tells the coach. Added 2026-10-08 after Rick Wong\'s campaign stopped for two days unnoticed.',
    options: { timeZone: 'Australia/Brisbane', dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' } }
  },
  {
    name: 'Invites Waiting',
    type: 'number',
    description: 'People queued to be invited in this client\'s campaigns (running and paused together), from the machine\'s own database. Zero with no invitations going out = the search needs topping up. Added 2026-10-08.',
    options: { precision: 0 }
  },
  {
    name: 'Trial Warning Sent',
    type: 'dateTime',
    description: 'When the coach (and, once switched on, the client) was warned that the Linked Helper trial ends in five days or less. Set once so it never repeats. services/lhCampaignWatch.js. Added 2026-10-08.',
    options: { timeZone: 'Australia/Brisbane', dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' } }
  },
  {
    name: 'LH Licence Bought',
    type: 'date',
    description: 'When this client bought their Linked Helper licence. Set by hand (or by /onboard) when they buy during the trial - the machine cannot see a purchase, so without it services/lhCampaignWatch.js still sends "your trial ends on ..." to someone who has paid. Any date here = no trial warning. Added 2026-10-27 after Alex Solti, Guy McPhee and Matthew Bulat were warned after buying. Since 2026-10-28 also filled in by itself once the machine screen shows a licence ending more than 45 days off (a paid licence, proven).',
    options: { dateFormat: { name: 'iso' } }
  },
  {
    name: 'LH Licence',
    type: 'singleLineText',
    description: 'The licence line Linked Helper last showed on the machine screen, e.g. "Pro license expires in 1 day (read 2026-10-28)" - Linked Helper calls the trial "Pro". Written by the machine report (lh-watchdog.py licence_state). Added 2026-10-28 after Alex Solti was told by his own Claude that his bought licence was about to expire.'
  },
  {
    name: 'LH Licence Ends',
    type: 'dateTime',
    description: 'When the Linked Helper licence ends, going by the machine screen. Drives the trial warning date and the "licence not active" alert (services/lhCampaignWatch.js rule 4). Added 2026-10-28.',
    options: { timeZone: 'Australia/Brisbane', dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' } }
  },
  {
    name: 'Licence Lapsed Alerted',
    type: 'dateTime',
    description: 'When the coach was told this Linked Helper licence does not look active (expired on screen, or the end date passed with no new one). Cleared - with an all-clear - when the screen shows time left again. Added 2026-10-28.',
    options: { timeZone: 'Australia/Brisbane', dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' } }
  },
  {
    name: 'Quiet Campaign Alerted',
    type: 'dateTime',
    description: 'When the coach was told this campaign had sent no invitation for four days. Once per episode; cleared by the next invitation, which also sends the coach an all-clear. While set, the campaign shows on the coach\'s Machine check (queue and Follow-Ups). services/lhCampaignWatch.js. Added 2026-10-08.',
    options: { timeZone: 'Australia/Brisbane', dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' } }
  },
  {
    name: 'Quiet Campaign Kind',
    type: 'singleLineText',
    description: 'Why the campaign went quiet, stamped with Quiet Campaign Alerted: empty (nobody left to invite), stopped (people waiting, runner on, nothing sent), runner-off (people waiting, machine IDLE), paused, exhausted. The portal\'s Machine check line reads this plus today\'s waiting count and runner state, so a campaign that ran out and was then topped up says "sending resumes" instead of "stopped sending - check your licence" (Matthew Bulat, 27 Oct 2026). Cleared with the stamp. services/lhCampaignWatch.js. Added 2026-10-28.',
  },
  {
    name: 'Campaign Paused Since',
    type: 'dateTime',
    description: 'When the machine first reported a PAUSED campaign that still had people queued to invite and had sent within 30 days. Two hours later, if still so, the coach and client are told (Paused Campaign Alerted). Cleared when no such campaign is left in the report. services/lhCampaignWatch.js. Added 2026-10-16 after Guy paused his own campaign by hand and an acceptance went unseen.',
    options: { timeZone: 'Australia/Brisbane', dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' } }
  },
  {
    name: 'Paused Campaign Alerted',
    type: 'dateTime',
    description: 'When the coach (and client) were told a campaign had been paused for two hours with people waiting - resume it or they accept unseen. Once per episode; cleared with Campaign Paused Since when the campaign is resumed, emptied or archived, which also sends the coach an all-clear. services/lhCampaignWatch.js. Added 2026-10-16.',
    options: { timeZone: 'Australia/Brisbane', dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' } }
  },
  {
    name: 'Monday Campaign Email',
    type: 'checkbox',
    description: 'Ticked = this client gets their own Monday campaign numbers email (sent, accepted, people left to invite, weeks left), coach copied. Unticked (the default) = they get nothing; the coach still sees their numbers in his own Monday email. services/lhWeeklyCampaignReport.js. Added 2026-10-16.',
    options: { icon: 'check', color: 'greenBright' }
  },
  {
    name: 'Stop Learning From Edits',
    type: 'checkbox',
    description: 'Ticked = the weekly pass stops turning the repeated draft edits of this client into instructions. Unticked (the default) = it learns: a change made 3+ times to 3+ people is folded into one instruction and the client is emailed with an undo link. services/wingguyEditLearner.js. Added 2026-11-04.',
    options: { icon: 'check', color: 'grayBright' }
  },
  {
    name: 'Machine Icon Proven',
    type: 'date',
    description: 'The day the client double-clicked the Remote Desktop icon on their OWN laptop and saw their Linked Helper machine (Tailscale on their laptop under their own account, the machine shared to them, the .rdp from scripts/make-client-rdp.js). Set by hand at the machine session - checklist step 14. Blank with Machine Tailscale filled = the client has no way into their own machine; the onboarding preflight flags it. Added 2026-09-26 after Sam Noble was told "icon on your desktop" and there was none.',
    options: { dateFormat: { name: 'iso' } }
  },
  {
    name: 'Machine Link',
    type: 'url',
    description: 'The web address that opens the client\'s Linked Helper machine in a browser (email, one-time code, then the desktop) - what the client uses INSTEAD of Tailscale and the Remote Desktop icon. Written by scripts/machine-browser-link.js, which also builds the Cloudflare side; never typed by hand. Handed out by the My Wingguy page, the extension updater (desktop shortcut) and the wingguy_open_machine tool. Blank = this client is still on the icon, or has no machine. Added 2026-09-29 after two calls in a row failed on the client\'s Tailscale setup.'
  },
  {
    name: 'Machine Link Emails',
    type: 'singleLineText',
    description: 'EXTRA people allowed to open this client\'s Machine Link, comma-separated emails - an assistant, or the client\'s personal address when their work mail swallows the code email. The client\'s own Client Email Address and their coach are always allowed and do not go here. After changing it, re-run scripts/machine-browser-link.js <Client-ID> - the field is the record, Cloudflare is what enforces it. Added 2026-09-29.'
  },
  {
    name: 'Reconnect',
    type: 'singleSelect',
    description: 'Yes = this client has the Reconnect and Potential disconnects sections on the Follow-Ups screen (docs/RECONNECT-BUILD-PLAN.md). Blank = off: nothing is read, scored or shown. Added 2026-10-05.',
    options: { choices: [{ name: 'Yes' }] }
  },
  {
    name: 'Reconnect Lead Cut-Off',
    type: 'number',
    description: 'The lowest Conversation Score (1-5) at which someone who is not yet a lead is brought in as one. Blank = 3. Raise it for a client whose 4s and 5s alone are months of work. Added 2026-10-05.',
    options: { precision: 0 }
  },
  {
    name: 'Client Journey',
    type: 'singleSelect',
    description: 'Yes = this client is shown the eight-stop journey (content/client-journey.json) with their own progress at the top of their Start Here page, from day one. Set to Yes automatically for every NEW client. Blank on clients who were set up before Reconnect existed - for them the journey would announce Reconnect before Guy has offered it; they are shown it anyway once their LinkedIn is connected or their Reconnect list is on. Added 2026-10-06.',
    options: { choices: [{ name: 'Yes' }] }
  },
  {
    name: 'Reconnect Disconnects',
    type: 'singleSelect',
    description: 'Yes = this client also has the optional disconnects extra: the Disconnect button on Reconnect rows and the Potential disconnects section, with approved people removed overnight by their Linked Helper machine. Blank = hidden entirely. Most clients never need it - only those near LinkedIn\'s 30,000 connection limit. Needs Reconnect = Yes and the removal campaign built on their machine. Added 2026-10-05.',
    options: { choices: [{ name: 'Yes' }] }
  },
  {
    name: 'Reconnect Daily Number',
    type: 'number',
    description: 'How many people the Reconnect section shows each morning. Blank = 20. A portion, never padded - fewer show when fewer qualify. Added 2026-10-05.',
    options: { precision: 0 }
  },
  {
    name: 'Unipile LinkedIn Account ID',
    type: 'singleLineText',
    description: 'The Unipile account_id of this client\'s LINKEDIN connection - a separate account from Unipile Account ID (mail and calendar). Read by services/linkedinNetworkSync.js, which never falls back to any other account. Blank = LinkedIn is not connected. Added 2026-10-05.'
  },
  {
    name: 'LinkedIn Connected At',
    type: 'dateTime',
    description: 'When the client connected LinkedIn to Unipile. The connection is for one month from here unless LinkedIn Feed = Yes. Added 2026-10-05.',
    options: { timeZone: 'Australia/Brisbane', dateFormat: { name: 'iso' }, timeFormat: { name: '24hour' } }
  },
  {
    name: 'LinkedIn Feed',
    type: 'singleSelect',
    description: 'Yes = keep the LinkedIn connection on Unipile past the first month (the client pays the monthly pass-through). Blank = it is disconnected a month after LinkedIn Connected At. Added 2026-10-05.',
    options: { choices: [{ name: 'Yes' }] }
  }
];

// Fields to ensure on every client Scoring Attributes table AND the template's (2026-10-23).
const ATTRIBUTES_TABLE = 'Scoring Attributes';
const ATTRIBUTES_FIELDS = [
  {
    name: 'Campaign Scope',
    type: 'singleSelect',
    description: "Which Linked Helper campaigns this attribute counts for (services/campaignScope.js). Blank = all campaigns. \"Only these campaigns\" / \"All except these campaigns\" + the campaigns in Scope Campaigns. A lead is scored only on the attributes that apply to its campaign. Added 2026-10-23 (Sam Noble: Barclayss vs Find Me First).",
    options: { choices: [{ name: 'Only these campaigns' }, { name: 'All except these campaigns' }] }
  },
  {
    name: 'Scope Campaigns',
    type: 'multilineText',
    description: "The Linked Helper campaigns for Campaign Scope, one per line, each starting with its Linked Helper campaign NUMBER (\"6 - Barclayss - Reach out\"). Only the number counts - the name is for reading. Blank when Campaign Scope is blank. Added 2026-10-23."
  }
];

// Fields to ensure on the master base's Referrals table (services/referralService.js).
// `linkedTable` names a table in the same base; ensureFields resolves it to linkedTableId at run time.
const REFERRALS_TABLE = 'Referrals';
const REFERRALS_FIELDS = [
  {
    name: 'Other Client',
    type: 'multipleRecordLinks',
    description: 'The other side of this introduction when they are ALSO one of Guy\'s clients (Client = the referrer for To Guy, the recipient for From Guy; Person stays the free-text name). Lets "have these two already been introduced?" (referralService.alreadyIntroduced, wingguy_referrals action=met) match client-to-client pairs by record, so the planner never suggests a pair already introduced. Written by wingguy_referrals log (other_client) and by Wingguy when it drafts an introduction between two clients. Added 2026-10-22.',
    linkedTable: 'Clients',
    // Airtable's create schema wants linkedTableId ALONE, or isReversed + prefersSingleRecordLink
    // together - one of the two on its own is a 422 (22 Oct 2026). linkedTableId is filled in by
    // ensureFields at run time.
    options: {}
  }
];

// ============================================
// HELPERS (Airtable Metadata API)
// ============================================

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getTables(baseId) {
  const response = await fetch(`https://api.airtable.com/v0/meta/bases/${baseId}/tables`, {
    headers: { 'Authorization': `Bearer ${process.env.AIRTABLE_API_KEY}` }
  });
  if (!response.ok) {
    throw new Error(`get tables ${baseId}: ${response.status} ${await response.text()}`);
  }
  return (await response.json()).tables;
}

async function addField(baseId, tableId, fieldDefinition) {
  const response = await fetch(`https://api.airtable.com/v0/meta/bases/${baseId}/tables/${tableId}/fields`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.AIRTABLE_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(fieldDefinition)
  });
  if (!response.ok) {
    throw new Error(`add field "${fieldDefinition.name}": ${response.status} ${await response.text()}`);
  }
  return await response.json();
}

const stats = { added: 0, skipped: 0, errors: 0 };

async function ensureFields(label, baseId, tableName, fieldDefs, dryRun) {
  process.stdout.write(`\n• ${label} (${baseId})\n`);
  let tables;
  try {
    tables = await getTables(baseId);
  } catch (err) {
    console.log(`    ❌ could not read schema: ${err.message}`);
    stats.errors++;
    return;
  }
  const table = tables.find((t) => t.name === tableName);
  if (!table) {
    console.log(`    ❌ table "${tableName}" not found`);
    stats.errors++;
    return;
  }
  const existingNames = new Set(table.fields.map((f) => f.name));
  for (const def of fieldDefs) {
    if (existingNames.has(def.name)) {
      console.log(`    ⏭️  "${def.name}" already exists`);
      stats.skipped++;
      continue;
    }
    if (dryRun) {
      console.log(`    ➕ would add "${def.name}" (${def.type})`);
      stats.added++;
      continue;
    }
    try {
      let toAdd = def;
      if (def.linkedTable) {
        const target = tables.find((t) => t.name === def.linkedTable);
        if (!target) throw new Error(`linked table "${def.linkedTable}" not found in this base`);
        const { linkedTable, ...rest } = def;
        toAdd = { ...rest, options: { ...(def.options || {}), linkedTableId: target.id } };
      }
      await addField(baseId, table.id, toAdd);
      console.log(`    ✅ added "${def.name}"`);
      stats.added++;
      await sleep(250); // be gentle with the metadata API rate limit
    } catch (err) {
      console.log(`    ❌ "${def.name}": ${err.message}`);
      stats.errors++;
    }
  }
}

async function getClients(filterClientId) {
  const base = new Airtable({ apiKey: process.env.AIRTABLE_API_KEY })
    .base(process.env.MASTER_CLIENTS_BASE_ID);
  const clients = [];
  await base(MASTER_TABLE).select({ fields: [CLIENT_ID_FIELD, BASE_ID_FIELD] })
    .eachPage((records, next) => {
      for (const r of records) {
        const baseId = r.get(BASE_ID_FIELD);
        const clientId = r.get(CLIENT_ID_FIELD);
        if (!baseId) continue;
        if (filterClientId && clientId !== filterClientId) continue;
        clients.push({ clientId: clientId || '(unnamed)', baseId });
      }
      next();
    });
  return clients;
}

// ============================================
// AUDIT — compare template vs all clients (read-only)
// ============================================

async function runAudit() {
  console.log('🔎 Schema audit — template vs clients (Leads table), read-only\n');
  const clients = await getClients(null);
  const total = clients.length;
  console.log(`Scanning ${total} client base(s) + template...\n`);

  const fieldInfo = new Map(); // name -> { count, type }
  for (const c of clients) {
    let tables;
    try { tables = await getTables(c.baseId); }
    catch (err) { console.log(`  ⚠ ${c.clientId}: ${err.message}`); continue; }
    const leads = tables.find((t) => t.name === LEADS_TABLE);
    if (!leads) { console.log(`  ⚠ ${c.clientId}: no Leads table`); continue; }
    for (const f of leads.fields) {
      const e = fieldInfo.get(f.name) || { count: 0, type: f.type };
      e.count++; fieldInfo.set(f.name, e);
    }
  }

  let templateFields = new Set();
  try {
    const tTables = await getTables(TEMPLATE_BASE_ID);
    const tLeads = tTables.find((t) => t.name === LEADS_TABLE);
    templateFields = new Set((tLeads ? tLeads.fields : []).map((f) => f.name));
  } catch (err) {
    console.log(`❌ could not read template (${TEMPLATE_BASE_ID}): ${err.message}`);
    return;
  }

  const missing = [...fieldInfo.entries()]
    .filter(([name]) => !templateFields.has(name))
    .sort((a, b) => b[1].count - a[1].count);

  console.log('\n=== Fields on clients but MISSING from the template ===');
  if (missing.length === 0) {
    console.log('  ✅ none — the template already has every field the clients have.');
  } else {
    for (const [name, info] of missing) {
      const flag = info.count === total ? '‼ ALL ' : (info.count * 2 >= total ? '· many ' : '  few  ');
      console.log(`  ${flag} ${info.count}/${total}  "${name}" (${info.type})`);
    }
    console.log('\n  ‼ = on every client → almost certainly belongs on the template too.');
  }

  const clientFieldNames = new Set(fieldInfo.keys());
  const templateOnly = [...templateFields].filter((n) => !clientFieldNames.has(n));
  if (templateOnly.length) {
    console.log('\n=== On the template but on NO client (template-only / possible cruft) ===');
    templateOnly.forEach((n) => console.log(`  • "${n}"`));
  }
  console.log('\n(audit only — no changes made)');
}

// ============================================
// MAIN
// ============================================

async function run() {
  const args = process.argv.slice(2);
  const audit = args.includes('--audit');
  const dryRun = args.includes('--dry-run');
  const skipTemplate = args.includes('--skip-template');
  const skipMaster = args.includes('--skip-master');
  // --master-only: touch nothing but the master Clients table (a master-only field, e.g. the
  // 2026-10-22 Email Unsubscribe Token, has no business opening 20 client bases).
  const masterOnly = args.includes('--master-only');
  const clientArg = args.find((a) => a.startsWith('--client='));
  const filterClientId = clientArg ? clientArg.split('=')[1] : null;

  console.log(`🔧 Ensure client fields${audit ? ' — AUDIT' : (dryRun ? ' — DRY RUN (no changes)' : '')}\n`);

  if (!process.env.AIRTABLE_API_KEY) { console.error('❌ AIRTABLE_API_KEY not set'); process.exit(1); }
  if (!process.env.MASTER_CLIENTS_BASE_ID) { console.error('❌ MASTER_CLIENTS_BASE_ID not set'); process.exit(1); }

  if (audit) { await runAudit(); return; }

  // 1) Leads-table fields on every client base
  if (masterOnly) {
    console.log('(--master-only: skipping client bases and the template)');
  } else {
    const clients = await getClients(filterClientId);
    console.log(`Found ${clients.length} client base(s)${filterClientId ? ` matching "${filterClientId}"` : ''}.`);
    for (const c of clients) {
      await ensureFields(`client: ${c.clientId}`, c.baseId, LEADS_TABLE, LEADS_FIELDS, dryRun);
      await ensureFields(`client: ${c.clientId}`, c.baseId, ATTRIBUTES_TABLE, ATTRIBUTES_FIELDS, dryRun);
    }
  }

  // 2) Leads-table fields on the template (default target — see header note)
  if (masterOnly) {
    // already said above
  } else if (!skipTemplate) {
    await ensureFields('CLIENT TEMPLATE', TEMPLATE_BASE_ID, LEADS_TABLE, LEADS_FIELDS, dryRun);
    await ensureFields('CLIENT TEMPLATE', TEMPLATE_BASE_ID, ATTRIBUTES_TABLE, ATTRIBUTES_FIELDS, dryRun);
  } else {
    console.log('\n(skipping template — --skip-template)');
  }

  // 3) Per-client config fields on the master Clients table
  if (!skipMaster) {
    await ensureFields('MASTER Clients table', process.env.MASTER_CLIENTS_BASE_ID, MASTER_TABLE, MASTER_FIELDS, dryRun);
    await ensureFields('MASTER Referrals table', process.env.MASTER_CLIENTS_BASE_ID, REFERRALS_TABLE, REFERRALS_FIELDS, dryRun);
  } else {
    console.log('\n(skipping master — --skip-master)');
  }

  console.log('\n' + '='.repeat(48));
  console.log(`📊 ${dryRun ? 'Would add' : 'Added'}: ${stats.added} | Skipped (exist): ${stats.skipped} | Errors: ${stats.errors}`);
  if (dryRun) console.log('🔍 Dry run — re-run without --dry-run to apply.');
  if (stats.errors > 0) process.exitCode = 1;
}

run().catch((err) => { console.error('\n❌ Fatal:', err.message); process.exit(1); });
