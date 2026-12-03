// routes/webhookHandlers.js
// This version includes updated logic for handling 'scoringStatus' for /lh-webhook/upsertLeadOnly
// and the corrected regex for trailing slash removal.
// MODIFIED: Corrected capitalization for "View In Sales Navigator".

const express = require('express');
const router = express.Router();

// --- Error Logging ---
// Removed old error logger - now using production issue tracking
const logCriticalError = async () => {};

// --- Dependencies needed for /lh-webhook/upsertLeadOnly ---
const { upsertLead } = require('../services/leadService.js');
const { alertAdmin } = require('../utils/appHelpers.js'); // For error alerting
const { firstText } = require('../utils/profileText');
const dirtyJSON = require('dirty-json');

// Import Airtable field constants for standardization
const { LEAD_FIELDS } = require('../constants/airtableUnifiedConstants.js');

// Import client service for multi-tenant support
const { getClientBase, getClientById } = require('../services/clientService.js');

// Files any message LH carried in the payload into the lead's Notes. No-ops unless the campaign
// has a "Send person to webhook" step after its messaging action (PRO licence) - see the module.
const { recordLhMessages } = require('../services/lhMessageNotes.js');

// --- LH sender guard (cross-tenant protection) ---
// Every LH payload announces the LinkedIn account that produced it (my_email / my_full_name).
// A campaign copied from one client to another keeps the original "Send person to webhook" URL,
// so the copier's connections get silently filed under the ORIGINAL client id (happened
// 2026-07-12: a campaign cloned from Guy's kept ?client=Guy and posted someone else's
// connections into his base, which then surfaced in his Thanks for Connecting queue).
// Modes via LH_SENDER_GUARD: warn (default: process the leads but alert admin) | block
// (skip foreign-sender leads + alert) | off. Expected sender = the client's
// "LH Account Email" field, falling back to "Client Email Address"; no expected email = no check.
// Alerts are deduped per client+sender so a multi-lead batch doesn't send a flood of emails.
const SENDER_GUARD_ALERT_SUPPRESS_MS = 6 * 60 * 60 * 1000; // one alert per client+sender per 6h
const senderGuardLastAlert = new Map();

function shouldSendSenderAlert(clientId, senderEmail) {
    const key = `${clientId}|${senderEmail}`;
    const last = senderGuardLastAlert.get(key);
    if (last && Date.now() - last < SENDER_GUARD_ALERT_SUPPRESS_MS) return false;
    senderGuardLastAlert.set(key, Date.now());
    return true;
}

// --- Structured Logging ---
// FIXED: Using unified logger factory to prevent "Object passed as sessionId" errors
const { createSafeLogger } = require('../utils/loggerHelper');

/* ------------------------------------------------------------------
    POST /lh-webhook/upsertLeadOnly?client=CLIENT_ID – Linked Helper Webhook
    (This endpoint saves/updates lead data in client-specific Airtable bases.
     It aims to preserve existing Scoring Status for connection updates and 
     sets "To Be Scored" for new profiles).
     
    REQUIRED: client query parameter to specify which client's base to use
------------------------------------------------------------------*/
router.post("/lh-webhook/upsertLeadOnly", async (req, res) => {
    let log; // Define log here to be accessible in the final catch block
    try {
        // Extract and validate client parameter
        const clientId = req.query.client;
        
        // Create client-specific logger using safe creation
        log = createSafeLogger(clientId || 'UNKNOWN', null, 'webhook');
        log.info("=== WEBHOOK REQUEST: /lh-webhook/upsertLeadOnly ===");
        
        if (!clientId) {
            log.error("Missing required 'client' parameter");
            return res.status(400).json({ 
                error: "Missing required 'client' parameter. Use: /lh-webhook/upsertLeadOnly?client=YOUR_CLIENT_ID" 
            });
        }

        // Get client information and validate client exists
        let client;
        try {
            client = await getClientById(clientId);
            if (!client) {
                log.error(`Invalid client ID: ${clientId}`);
                return res.status(401).json({ 
                    error: "Invalid client ID. Please check your client parameter." 
                });
            }
        } catch (clientError) {
            log.error(`Error validating client ${clientId}: ${clientError.message}`);
    await logCriticalError(clientError, { operation: 'lh_webhook_upsertLeadOnly', isSearch: true, clientId: clientId }).catch(() => {});
            return res.status(401).json({ 
                error: "Failed to validate client. Please check your client parameter." 
            });
        }

        // Check if client is active - CRITICAL SECURITY CHECK
        if (client.status !== 'Active') {
            log.warn(`Inactive client attempted webhook access: ${clientId} (status: ${client.status})`);
            // Linked Helper sends every lead it finds, so one email per refusal
            // flooded Guy's inbox. First refusal emails, then a weekly reminder.
            const lapse = require('../services/billingLapseService.js');
            const verdict = await lapse.shouldAlertInactiveWebhook(clientId, client.status);
            if (verdict.alert) {
                await alertAdmin(`${client.clientName || clientId} is ${client.status} but Linked Helper is still sending leads`, lapse.inactiveWebhookText(client, verdict));
            }
            return res.status(403).json({ 
                error: "Client account is not active. Please check your account status.",
                clientStatus: client.status
            });
        }

        // Get client-specific Airtable base
        let clientAirtableBase;
        try {
            clientAirtableBase = await getClientBase(client.airtableBaseId);
            if (!clientAirtableBase) {
                log.error(`Cannot get Airtable base for client ${clientId}`);
                return res.status(503).json({ 
                    error: "Service temporarily unavailable. Client's Airtable base not accessible." 
                });
            }
        } catch (baseError) {
            log.error(`Error getting Airtable base for client ${clientId}: ${baseError.message}`);
    logCriticalError(baseError, { operation: 'unknown' }).catch(() => {});
            return res.status(503).json({ 
                error: "Service temporarily unavailable. Failed to access client's database." 
            });
        }

        log.info(`Processing for client: ${client.clientName} (${clientId})`);

        // ADDED: Enhanced JSON processing with dirty-json fallback for malformed data
        let processedBody;
        try {
            // If the body is a string, try to parse it as JSON.
            if (typeof req.body === 'string') {
                try {
                    processedBody = JSON.parse(req.body);
                } catch (e) {
                    log.warn("Request body is a string but not valid JSON. Attempting to process as-is.");
                    processedBody = req.body; // Keep as string if parsing fails
                }
            } else {
                processedBody = req.body;
            }

            // Function to recursively parse stringified JSON within an object
            const PROSE_FIELD = /^(summary|about|bio|occupation|position|linkedinDescription)$|headline|description|message|note|name|title|text|organization|company|location|school/i;
            function processObjectForStringifiedJSON(obj) {
                if (!obj || typeof obj !== 'object') return obj;
                
                for (const [key, value] of Object.entries(obj)) {
                    // Prose is never JSON. On 2 Dec 2026 an About that simply BEGAN with a bracket was
                    // "repaired" by dirty-json into an array, and the lead save crashed on it. Fields a
                    // person writes in their own words are left exactly as sent.
                    if (PROSE_FIELD.test(key)) continue;
                    if (typeof value === 'string' && (value.startsWith('{') || value.startsWith('['))) {
                        try {
                            obj[key] = JSON.parse(value);
                            log.debug(`Successfully parsed stringified JSON in field: ${key}`);
                        } catch (parseError) {
                            try {
    logCriticalError(parseError, { operation: 'unknown' }).catch(() => {});
                                obj[key] = dirtyJSON.parse(value);
                                log.info(`dirty-json successfully parsed malformed JSON in field: ${key}`);
                            } catch (dirtyError) {
                                log.warn(`Failed to parse JSON in field ${key} with both JSON.parse and dirty-json. Keeping original string.`);
    logCriticalError(dirtyError, { operation: 'unknown' }).catch(() => {});
                            }
                        }
                    } else if (typeof value === 'object') {
                        processObjectForStringifiedJSON(value);
                    }
                }
            }
            
            if (Array.isArray(processedBody)) {
                processedBody.forEach(item => processObjectForStringifiedJSON(item));
            } else if (typeof processedBody === 'object') {
                processObjectForStringifiedJSON(processedBody);
            }

        } catch (bodyProcessingError) {
            logCriticalError(bodyProcessingError, { 
                operation: 'json_parse_webhook_body',
                expectedBehavior: true 
            }).catch(() => {});
            log.error("Error processing request body with enhanced JSON parsing:", bodyProcessingError.message);
            processedBody = req.body; // Fallback
        }

        const rawLeadsFromWebhook = Array.isArray(processedBody) ? processedBody : (processedBody ? [processedBody] : []);
        log.info(`Received ${rawLeadsFromWebhook.length} leads for processing`);
        
        if (rawLeadsFromWebhook.length > 0) {
            log.debug("First raw lead payload:", JSON.stringify(rawLeadsFromWebhook[0], null, 2));
        }

        if (rawLeadsFromWebhook.length === 0) {
            return res.json({ message: `No leads provided in /lh-webhook/upsertLeadOnly payload for client ${clientId}.` });
        }

        // --- Sample-data filter: drop LH test payloads before they become leads ---
        // Clicking "Test" on a "Send person to webhook" step posts made-up sample data (2026-10-15:
        // "Alex Morgan" <alex.morgan@acme.example> / taylor-brooks landed in Guy's Leads and tripped
        // the sender guard). Reserved example/test domains can never be a real LinkedIn login, so
        // anything sent from one is dropped quietly - no lead, no alert.
        const RESERVED_SENDER_DOMAIN = /@(?:[^@\s]+\.)?(?:example|test|invalid|localhost|example\.(?:com|net|org))$/i;
        const isSamplePayload = lh => RESERVED_SENDER_DOMAIN.test(String(lh?.my_email || '').trim());
        const sampleCount = rawLeadsFromWebhook.filter(isSamplePayload).length;
        if (sampleCount > 0) {
            log.info(`Dropped ${sampleCount} sample/test lead(s) for client ${clientId} (sender on a reserved example domain)`);
            for (let i = rawLeadsFromWebhook.length - 1; i >= 0; i--) {
                if (isSamplePayload(rawLeadsFromWebhook[i])) rawLeadsFromWebhook.splice(i, 1);
            }
            if (rawLeadsFromWebhook.length === 0) {
                return res.json({ message: `Sample/test payload ignored for client ${clientId}.`, ignoredSampleLeads: sampleCount });
            }
        }

        // --- LH sender guard: does this payload actually come from this client's account? ---
        const guardMode = String(process.env.LH_SENDER_GUARD || 'warn').toLowerCase();
        const expectedSenderEmail = String(client.lhAccountEmail || client.clientEmailAddress || '').trim().toLowerCase();
        const foreignSenders = new Set();
        if (guardMode !== 'off' && expectedSenderEmail) {
            for (const lh of rawLeadsFromWebhook) {
                const senderEmail = String(lh?.my_email || '').trim().toLowerCase();
                if (senderEmail && senderEmail !== expectedSenderEmail) foreignSenders.add(senderEmail);
            }
        }
        if (foreignSenders.size > 0) {
            for (const senderEmail of foreignSenders) {
                const sample = rawLeadsFromWebhook.filter(lh => String(lh?.my_email || '').trim().toLowerCase() === senderEmail);
                const senderName = sample[0]?.my_full_name || 'unknown';
                const campaigns = [...new Set(sample.map(lh => lh?.campaign_name).filter(Boolean))].join(', ') || 'unknown';
                const sampleUrls = sample.slice(0, 5).map(lh => lh?.profile_url || lh?.profileUrl || 'no-url').join('\n');
                log.warn(`SENDER GUARD (${guardMode}): payload for client ${clientId} sent by ${senderEmail} (${senderName}), expected ${expectedSenderEmail}. Campaign(s): ${campaigns}. ${sample.length} lead(s).`);
                if (shouldSendSenderAlert(clientId, senderEmail)) {
                    await alertAdmin(
                        `LH webhook sender mismatch for client ${clientId}`,
                        `Client: ${client.clientName} (${clientId})\n` +
                        `Expected sender: ${expectedSenderEmail}\n` +
                        `Actual sender: ${senderEmail} (${senderName})\n` +
                        `Campaign(s): ${campaigns}\n` +
                        `Guard mode: ${guardMode} — ${guardMode === 'block' ? 'these leads were NOT saved' : 'these leads WERE saved (warn-only)'}\n` +
                        `Leads in this batch from that sender: ${sample.length}\n` +
                        `Sample profiles:\n${sampleUrls}\n\n` +
                        `If this sender IS legitimate for this client, set "LH Account Email" on the client record to ${senderEmail}.\n` +
                        `If not, that sender's Linked Helper campaign has a stale "Send person to webhook" URL — its ?client= parameter needs fixing.`
                    ).catch(() => {});
                }
            }
        }

        let processedCount = 0;
        let errorCount = 0;
        let skippedForeignCount = 0;
        let messagesFiledCount = 0;

        const salesNavBaseUrl = "https://www.linkedin.com/sales/lead/"; // Define this once

        for (const lh of rawLeadsFromWebhook) {
            try {
                if (guardMode === 'block' && foreignSenders.has(String(lh?.my_email || '').trim().toLowerCase())) {
                    skippedForeignCount++;
                    continue;
                }
                const rawUrl = lh.profileUrl ||
                               lh.linkedinProfileUrl || 
                               lh.profile_url || 
                               (lh.publicId ? `https://www.linkedin.com/in/${lh.publicId}/` : null) ||
                               (lh.memberId ? `https://www.linkedin.com/profile/view?id=${lh.memberId}` : null);

                if (!rawUrl) {
                    log.warn("Skipping lead due to missing URL identifier. Lead data:", JSON.stringify(lh, null, 2));
                    errorCount++; 
                    continue;
                }

                const isLikelyExistingConnectionUpdate = (
                    lh.connectionDegree === "1st" ||
                    (typeof lh.distance === "string" && lh.distance.endsWith("_1")) ||
                    (typeof lh.member_distance === "string" && lh.member_distance.endsWith("_1")) ||
                    lh.degree === 1 ||
                    lh.connectionStatus === "Connected" ||
                    lh.linkedinConnectionStatus === "Connected"
                );

                const scoringStatusForThisLead = isLikelyExistingConnectionUpdate ? undefined : "To Be Scored";
                
                // ***** START: Construct Sales Navigator URL *****
                let salesNavigatorUrl = null;
                if (lh.sn_hash_id && typeof lh.sn_hash_id === 'string' && lh.sn_hash_id.trim() !== '') {
                    const coreSnHashId = lh.sn_hash_id.split(',')[0].trim(); // Get part before comma
                    if (coreSnHashId) {
                        salesNavigatorUrl = `${salesNavBaseUrl}${coreSnHashId}`;
                    }
                }
                // ***** END: Construct Sales Navigator URL *****

                // DEBUG: Log name fields to understand the data structure
                log.debug(`Name fields for ${rawUrl}: firstName=${lh.firstName}, lastName=${lh.lastName}, first_name=${lh.first_name}, last_name=${lh.last_name}`);
                log.debug(`All available fields:`, Object.keys(lh));
                
                const leadForUpsert = {
                    [LEAD_FIELDS.FIRST_NAME]: lh.firstName || lh.first_name || "", 
                    [LEAD_FIELDS.LAST_NAME]: lh.lastName || lh.last_name || "",
                    firstName: lh.firstName || lh.first_name || "",  // Add camelCase for upsertLead function
                    lastName: lh.lastName || lh.last_name || "",     // Add camelCase for upsertLead function
                    [LEAD_FIELDS.HEADLINE]: firstText(lh.headline),
                    [LEAD_FIELDS.LOCATION]: lh.locationName || lh.location_name || lh.location || "",
                    locationName: lh.locationName || lh.location_name || lh.location || "",  // Add camelCase for upsertLead function
                    [LEAD_FIELDS.PHONE]: (lh.phoneNumbers || [])[0]?.value || lh.phone_1 || lh.phone_2 || "",
                    [LEAD_FIELDS.EMAIL]: lh.email || lh.workEmail || "",
                    [LEAD_FIELDS.LINKEDIN_PROFILE_URL]: rawUrl ? rawUrl.replace(/\/$/, "") : null, 
                    linkedinProfileUrl: rawUrl ? rawUrl.replace(/\/$/, "") : null,  // Property name the function expects
                    [LEAD_FIELDS.VIEW_IN_SALES_NAVIGATOR]: salesNavigatorUrl, 
                    [LEAD_FIELDS.JOB_TITLE]: lh.headline || lh.occupation || lh.position || (lh.experience && lh.experience[0] ? lh.experience[0].title : "") || "",
                    [LEAD_FIELDS.COMPANY_NAME]: lh.companyName || (lh.company ? lh.company.name : "") || (lh.experience && lh.experience[0] ? lh.experience[0].company : "") || lh.organization_1 || "",
                    [LEAD_FIELDS.ABOUT]: firstText(lh.summary, lh.bio, lh.about),
                    [LEAD_FIELDS.SCORING_STATUS]: scoringStatusForThisLead, 
                    [LEAD_FIELDS.LINKEDIN_CONNECTION_STATUS]: lh.connectionStatus || lh.linkedinConnectionStatus || "Unknown",
                    connectionSince: lh.connected_at || lh.connectedAt || lh.connectionDate,  // Pass connection date to upsertLead
                    [LEAD_FIELDS.PROFILE_FULL_JSON]: JSON.stringify(lh),
                    [LEAD_FIELDS.RAW_PROFILE_DATA]: JSON.stringify(lh),
                    raw: lh  // originalLeadData for fallback URL lookup
                };
                
                // Use the original working upsertLead function from leadService.js
                // Pass the entire leadForUpsert object and the client-specific Airtable base
                const upsertedRecordId = await upsertLead(
                    leadForUpsert,      // The complete lead object
                    null,               // finalScore
                    null,               // aiProfileAssessment
                    null,               // attribute_reasoning_obj
                    null,               // attributeBreakdown
                    null,               // auFlag
                    null,               // ai_excluded_val
                    null,               // exclude_details_val
                    clientAirtableBase  // Use the client-specific Airtable base
                );
                processedCount++;

                // A message LH sent is invisible to everything downstream until it is in Notes -
                // the follow-up sweep reads Notes to date the last contact. Deliberately after the
                // upsert and swallowed on failure: filing history must never cost us the lead.
                const filed = await recordLhMessages({
                    base: clientAirtableBase,
                    recordId: upsertedRecordId,
                    lh,
                    clientName: client.clientName,
                    timezone: client.timezone,
                    log
                });
                messagesFiledCount += filed.added;
            } catch (upsertError) {
                errorCount++;
                log.error(`Error upserting lead (Attempted URL: ${lh.profileUrl || lh.linkedinProfileUrl || lh.profile_url || 'N/A'}): ${upsertError.message}`, upsertError.stack);
    logCriticalError(upsertError, { operation: 'unknown' }).catch(() => {});
                await alertAdmin("Lead Upsert Error in /lh-webhook/upsertLeadOnly", `Client: ${clientId}\\nAttempted URL: ${lh.profileUrl || lh.linkedinProfileUrl || lh.profile_url || 'N/A'}\\nError: ${upsertError.message}`);
            }
        }
        log.info(`Processing finished. Upserted/Updated: ${processedCount}, Failed: ${errorCount}, Skipped (foreign sender): ${skippedForeignCount}, Messages filed to Notes: ${messagesFiledCount}`);
        if (!res.headersSent) {
            res.json({ message: `Client ${clientId}: Upserted/Updated ${processedCount} LH profiles, Failed: ${errorCount}${skippedForeignCount ? `, Skipped (foreign sender): ${skippedForeignCount}` : ''}${messagesFiledCount ? `, Messages filed: ${messagesFiledCount}` : ''}` });
        }
    } catch (err) {
        const finalClientId = req.query.client || 'unknown';
        // FIXED: Using createLogger instead of direct StructuredLogger instantiation
        const finalLog = log || createLogger({ runId: 'SYSTEM', clientId: finalClientId, operation: 'webhook' });
        finalLog.error(`Critical error in /lh-webhook/upsertLeadOnly: ${err.message}`, err.stack);
        
        // Log to Airtable Error Log
        await logCriticalError(err, {
            endpoint: 'POST /lh-webhook/upsertLeadOnly',
            clientId: finalClientId,
            webhookPayload: req.body
        }).catch(() => {});
        
        await alertAdmin("Critical Error in /lh-webhook/upsertLeadOnly", `Client: ${req.query.client || 'unknown'}\\nError: ${err.message}`);
        if (!res.headersSent) {
            res.status(500).json({ error: err.message });
        }
    }
});

module.exports = router;