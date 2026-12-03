/**
 * Mint the "connect your calendar" link for a client - CALENDAR ONLY, no email
 * (services/unipileHostedAuth.js). For a client who will not let Wingguy near their email.
 * Google's or Microsoft's approval screen asks for the diary (and, on Google, "see your email
 * address", which only tells Unipile whose account it is) - nothing about reading mail. When they
 * approve, their record sets itself: calendar on Unipile, Email Provider blank.
 *
 * Run as a Render one-off job (it needs the server's Unipile key).
 *
 * Usage:
 *   node scripts/calendar-connect-link.js --tenant=Client-Id
 *
 * The link lasts 24 hours. A client who later wants email too gets the normal full link
 * (the portal's Connect button), and approving that one adds mail.
 */

require('dotenv').config();

const arg = process.argv.slice(2).find((a) => a.startsWith('--tenant='));
const tenant = arg ? arg.slice('--tenant='.length) : '';
if (!tenant) { console.error('[calendar-connect-link] --tenant=Client-Id is required'); process.exit(1); }

(async () => {
  const clientService = require('../services/clientService');
  const client = await clientService.getClientById(tenant);
  if (!client) { console.error(`[calendar-connect-link] no client ${tenant}`); process.exit(1); }
  if (client.unipileAccountId) {
    console.log(`[calendar-connect-link] NOTE: ${tenant} already has a connection on file (${client.unipileAccountId}, email provider ${client.emailProvider || 'blank'}). Approving this link REPLACES it with calendar only - their email stops being read. The old account stays in Unipile (and billed) until deleted there.`);
  }
  const link = await require('../services/unipileHostedAuth').mintHostedLink(tenant, { calendarOnly: true });
  console.log(`[calendar-connect-link] ${tenant} - CALENDAR ONLY - expires ${link.expiresAt}`);
  console.log(`LINK ${link.url}`);
  process.exit(0);
})().catch((e) => { console.error(`[calendar-connect-link] FAILED - ${e.message}`); process.exit(1); });
