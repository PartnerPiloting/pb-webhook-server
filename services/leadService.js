// services/leadService.js
// UPDATED to better handle Scoring Status on updates and Date Connected
// MODIFIED: To include "View In Sales Navigator" field
// ENHANCED: To support run tracking metrics
// MIGRATED: To use unified constants

const base = require('../config/airtableClient.js'); 
const { createLogger } = require('../utils/contextLogger');

// Create module-level logger for lead service
const logger = createLogger({ 
    runId: 'SYSTEM', 
    clientId: 'SYSTEM', 
    operation: 'lead-service' 
});
// Removed old error logger - now using production issue tracking
const logCriticalError = async () => {};
const { getLastTwoOrgs, canonicalUrl, safeDate } = require('../utils/appHelpers.js');
const { canonicalLinkedinSlug, slugPrefilterFormula, findExactSlugMatch, escapeFormulaText } = require('../utils/linkedinCanonical');
const { slimLead } = require('../promptBuilder.js');
const airtableService = require('./airtableService');
// Updated to use new run ID system
const runIdSystem = require('./runIdSystem');
const { safeUpdateMetrics } = require('./runRecordAdapterSimple');

// Import unified constants
const { CLIENT_TABLES, LEAD_FIELDS, SCORING_STATUS_VALUES, CONNECTION_STATUS_VALUES, LEAD_STATUS_VALUES, CLIENT_RUN_FIELDS } = require('../constants/airtableUnifiedConstants');
const { validateFieldNames, createValidatedObject } = require('../utils/airtableFieldValidator');
const { repairLeadName } = require('../utils/nameNormalizer');
const { firstText } = require('../utils/profileText');
const leadCampaign = require('./leadCampaign');

const writeLeadFields = (write, fields) => leadCampaign.writeFields(write, fields, logger);

// Duplicate check by LinkedIn address, computed at query time (2026-09-04). This replaces the
// old `{Profile Key} = key` lookup: Profile Key was a formula field the Airtable API cannot
// create, so every new client base needed a hand-built field before leads could be
// de-duplicated. Nothing is stored now - the stored address is canonicalised INSIDE the query,
// so a client editing a URL in Airtable can never leave a stale key behind. Existing bases keep
// their Profile Key field; it is simply no longer read.
//
// Slug handshake first, the same one wingguyLeads.createLead uses (SEARCH prefilter, then
// strict canonical-slug equality - never containment). Slug equality is a superset of the old
// canonical-URL equality for any /in/ address, so old-base behaviour is preserved. Addresses
// without an /in/ slug (profile/view?id=...) fall back to exact canonical-URL equality, which
// is precisely what the Profile Key formula used to compute.
async function findExistingLeadByUrl(airtableBase, url) {
    const urlField = LEAD_FIELDS.LINKEDIN_PROFILE_URL;
    const slug = canonicalLinkedinSlug(url);
    if (slug) {
        const candidates = await airtableBase(CLIENT_TABLES.LEADS).select({
            filterByFormula: slugPrefilterFormula(slug, urlField),
            maxRecords: 50
        }).firstPage();
        return findExactSlugMatch(candidates, slug, urlField);
    }
    const key = escapeFormulaText(canonicalUrl(url));
    const f = `{${urlField}}`;
    const canonicalStored = `LOWER(SUBSTITUTE(SUBSTITUTE(IF(RIGHT(${f}, 1) = "/", LEFT(${f}, LEN(${f}) - 1), ${f}), "https://", ""), "http://", ""))`;
    return airtableBase(CLIENT_TABLES.LEADS).select({
        filterByFormula: `${canonicalStored} = "${key}"`,
        maxRecords: 1
    }).firstPage();
}

// OTHER ADDRESSES FOR THE SAME PERSON (Guy, 30 Nov 2026). A LinkedIn member can have more than one
// /in/ address: the one LinkedIn made up for them (tom-wilson-2162a6ab) and a custom one they chose
// later (tom--wilson). The old one still opens the profile, so it is what a contact, an old email
// signature or a hand-added lead usually holds. Linked Helper reports the CURRENT one as profile_url
// and lists the others as public_id_2, public_id_3... On 29 Nov Tom Wilson's overnight fill-in
// arrived under his custom address, found no lead with that address, and bred a second Tom Wilson
// while the lead Guy had promoted stayed empty. So when the main address finds nobody, the other
// addresses Linked Helper sent for this same person are tried before a new lead is made.
function otherLinkedinSlugs(raw = {}, mainUrl = '') {
    const main = canonicalLinkedinSlug(mainUrl);
    const out = [];
    const add = (v) => {
        if (typeof v !== 'string' || !v.trim()) return;
        const slug = canonicalLinkedinSlug(/linkedin\.com/i.test(v) ? v : `https://www.linkedin.com/in/${v.trim()}/`);
        if (slug && slug !== main && !out.includes(slug)) out.push(slug);
    };
    if (raw && typeof raw === 'object') {
        add(raw.public_id);
        for (const k of Object.keys(raw).filter((x) => /^public_id_\d+$/.test(x)).sort((x, y) => Number(x.slice(10)) - Number(y.slice(10)))) add(raw[k]);
    }
    return out.slice(0, 5);
}

async function findExistingLeadByOtherAddress(airtableBase, raw, mainUrl) {
    for (const slug of otherLinkedinSlugs(raw, mainUrl)) {
        const found = await findExistingLeadByUrl(airtableBase, `https://www.linkedin.com/in/${slug}/`);
        if (found.length) return { records: found, slug };
    }
    return { records: [], slug: null };
}

/**
 * Should an EXISTING lead be queued for scoring because its first-ever profile is arriving now?
 * Yes only when: the caller passed no scoring status, the record has never had a profile, the record
 * has no scoring status of its own, and this arrival carries a profile. Pure - see upsertLead.
 */
function neverProfiledWantsScoring(existingFields = {}, incoming = {}) {
    const filled = (v) => String(v == null ? '' : v).trim() !== '';
    return incoming[LEAD_FIELDS.SCORING_STATUS] === undefined
        && !filled(existingFields[LEAD_FIELDS.PROFILE_FULL_JSON])
        && !filled(existingFields[LEAD_FIELDS.SCORING_STATUS])
        && filled(incoming[LEAD_FIELDS.PROFILE_FULL_JSON]);
}

async function upsertLead(
    lead,
    finalScore = null,
    aiProfileAssessment = null,
    attribute_reasoning_obj = null, 
    attributeBreakdown = null,
    auFlag = null,
    ai_excluded_val = null,         
    exclude_details_val = null,
    clientAirtableBase = null,  // Optional client-specific Airtable base
    trackingInfo = null         // NEW: Optional tracking info for run metrics
) {
    // Use client-specific base if provided, otherwise use global base
    const airtableBase = clientAirtableBase || base;
    
    if (!airtableBase) {
        logger.error("CRITICAL ERROR in leadService/upsertLead: Airtable Base is not initialized. Cannot proceed.");
        throw new Error("Airtable base is not available in leadService. Check config/airtableClient.js logs.");
    }
    
    // Initialize tracking variables
    let isNewLead = false;
    let isScored = false;
    let tokenUsage = 0;

    const {
        firstName = "", lastName = "", headline: lhHeadline = "",
        linkedinHeadline = "", linkedinJobTitle = "", linkedinCompanyName = "", linkedinDescription = "",
        linkedinProfileUrl = "", connectionDegree = "", 
        linkedinJobDateRange = "", linkedinJobDescription = "",
        linkedinPreviousJobDateRange = "", linkedinPreviousJobDescription = "",
        refreshedAt = "", profileUrl: fallbackProfileUrl = "",
        emailAddress = "", phoneNumber = "", locationName = "",
        connectionSince, 
        scoringStatus, 
        raw, 
        [LEAD_FIELDS.VIEW_IN_SALES_NAVIGATOR]: viewInSalesNavigatorUrl, // Using constant instead of string literal
        ...rest 
    } = lead;

    const originalLeadData = raw || lead;

    // Strip trailing professional credentials (GAICD, CFP, CFO, …) so they don't get stored as
    // part of the name (e.g. "Hepworth GAICD" -> "Hepworth"). Only removes recognised trailing
    // credentials; a normal multi-word surname is left intact.
    // Fallback: when Linked Helper collapses the name and the last name comes out broken
    // (blank, symbol-only like "-", or just a credential like "Gaicd"/"Cfo"), recover the real
    // surname from the full display name LinkedIn gave us (original_full_name). The first name is
    // left as sent, unless it is that same surname ("Wilk" + blank for "Mat Wilk") - see
    // repairLeadName in utils/nameNormalizer.js.
    const { firstName: cleanFirstName, lastName: cleanLastName } = repairLeadName(
        firstName, lastName,
        originalLeadData.original_full_name || originalLeadData.originalFullName
            || originalLeadData.fullName || originalLeadData.full_name || originalLeadData.name || '');

    let jobHistory = [
        linkedinJobDateRange ? `Current:\n${linkedinJobDateRange} — ${linkedinJobDescription}` : "",
        linkedinPreviousJobDateRange ? `Previous:\n${linkedinPreviousJobDateRange} — ${linkedinPreviousJobDescription}` : ""
    ].filter(Boolean).join("\n");

    if (!jobHistory && originalLeadData) {
        const hist = getLastTwoOrgs(originalLeadData); 
        if (hist) jobHistory = hist;
    }

    let finalUrl = (linkedinProfileUrl || fallbackProfileUrl || "").replace(/\/$/, "");
    if (!finalUrl) {
        const slug = originalLeadData.publicId || originalLeadData.publicIdentifier;
        const mid = originalLeadData.memberId || originalLeadData.profileId;
        if (slug) finalUrl = `https://www.linkedin.com/in/${slug}/`;
        else if (mid) finalUrl = `https://www.linkedin.com/profile/view?id=${mid}`;
    }
    if (!finalUrl && originalLeadData.profile_url) {
         finalUrl = originalLeadData.profile_url.trim().replace(/\/$/, "");
    }

    if (!finalUrl) {
        logger.warn("leadService/upsertLead: Skipping upsert. No finalUrl could be determined for lead:", firstName, lastName);
        return; 
    }

    let currentConnectionStatus = CONNECTION_STATUS_VALUES.CANDIDATE; 
    if (connectionDegree === "1st") currentConnectionStatus = CONNECTION_STATUS_VALUES.CONNECTED;
    else if (lead.linkedinConnectionStatus === CONNECTION_STATUS_VALUES.PENDING) currentConnectionStatus = CONNECTION_STATUS_VALUES.PENDING;
    else if (originalLeadData.connectionStatus) currentConnectionStatus = originalLeadData.connectionStatus;


    const profileForJsonField = slimLead(originalLeadData);

    const fields = {
        [LEAD_FIELDS.LINKEDIN_PROFILE_URL]: finalUrl,
        [LEAD_FIELDS.FIRST_NAME]: cleanFirstName,
        [LEAD_FIELDS.LAST_NAME]: cleanLastName,
        [LEAD_FIELDS.HEADLINE]: firstText(linkedinHeadline, lhHeadline, originalLeadData.headline),
        [LEAD_FIELDS.JOB_TITLE]: linkedinJobTitle || originalLeadData.occupation || originalLeadData.position || "",
        [LEAD_FIELDS.COMPANY_NAME]: linkedinCompanyName || (originalLeadData.company ? originalLeadData.company.name : "") || originalLeadData.organization_1 || "",
        // Always plain text - Airtable refuses an object or array in a text field.
        [LEAD_FIELDS.ABOUT]: firstText(linkedinDescription, originalLeadData.summary, originalLeadData.bio, originalLeadData.about),
        [LEAD_FIELDS.JOB_HISTORY]: jobHistory,
        [LEAD_FIELDS.LINKEDIN_CONNECTION_STATUS]: currentConnectionStatus,
        [LEAD_FIELDS.STATUS]: LEAD_STATUS_VALUES.IN_PROCESS, 
        [LEAD_FIELDS.LOCATION]: locationName || originalLeadData.location_name || originalLeadData.location || "",
        [LEAD_FIELDS.DATE_CONNECTED]: safeDate(connectionSince)
            || safeDate(originalLeadData.connectedAt)
            || safeDate(originalLeadData.connectionDate)
            // LEGACY-IMPORT FALLBACK (2026-07-20): Linked Helper often sends no connected_at for
            // bulk-imported EXISTING 1st connections (the real old date arrives in invited_date
            // instead). Without this, such leads were stamped with today's date and looked
            // system-era - breaking any "connected before X" cutoff. Fall back to the invite date
            // so the lead keeps its REAL old date. Guarded on Connected so a pending/2nd-degree
            // invite (which also carries an invited_date) is never mistaken for a connection.
            || (currentConnectionStatus === CONNECTION_STATUS_VALUES.CONNECTED
                ? (safeDate(originalLeadData.invited_date_iso)
                    || safeDate(originalLeadData.invited_date)
                    // NO "TODAY" (Guy, 27 Nov 2026): a 1st-degree person who arrives with no date at
                    // all - an old connection a visit-only campaign looked at - used to be stamped as
                    // connected TODAY, so years-old connections landed in "New connections to welcome"
                    // and /wg thanked them for connecting. Blank is honest, and blank gets filled with
                    // the REAL date (services/connectedDateFill.js, and the LinkedIn list copy).
                    || null)
                : null),
        [LEAD_FIELDS.EMAIL]: emailAddress || originalLeadData.email || originalLeadData.workEmail || originalLeadData.email_1 || originalLeadData.email_2 || "",
        [LEAD_FIELDS.PHONE]: phoneNumber || originalLeadData.phone || (originalLeadData.phoneNumbers || [])[0]?.value || originalLeadData.phone_1 || originalLeadData.phone_2 || "",
        [LEAD_FIELDS.REFRESHED_AT]: refreshedAt ? new Date(refreshedAt) : (originalLeadData.lastRefreshed ? new Date(originalLeadData.lastRefreshed) : null),
        [LEAD_FIELDS.PROFILE_FULL_JSON]: JSON.stringify(profileForJsonField),
        [LEAD_FIELDS.RAW_PROFILE_DATA]: JSON.stringify(originalLeadData),

        // Use constant for Sales Navigator field
        [LEAD_FIELDS.VIEW_IN_SALES_NAVIGATOR]: viewInSalesNavigatorUrl || null
    };

    // The Linked Helper campaign that sent this lead, as its own field so the portal can filter on
    // it (services/leadCampaign.js). Only ever set from what Linked Helper sent: a lead arriving with
    // no campaign leaves the field alone, so a client's own choice on a hand-added lead survives.
    const lhCampaignName = leadCampaign.campaignNameFromRaw(originalLeadData);
    if (lhCampaignName) fields[leadCampaign.FIELD] = lhCampaignName;

    // --- MODIFIED Scoring Status Handling ---
    if (scoringStatus !== undefined) { // Only include if explicitly passed (e.g., "To Be Scored" for new leads)
        fields[LEAD_FIELDS.SCORING_STATUS] = scoringStatus;
    }
    // --- END MODIFIED Scoring Status Handling ---

    if (finalScore !== null) fields[LEAD_FIELDS.AI_SCORE] = Math.round(finalScore * 100) / 100;
    if (aiProfileAssessment !== null) fields[LEAD_FIELDS.AI_PROFILE_ASSESSMENT] = String(aiProfileAssessment || "");
    if (attributeBreakdown !== null) fields[LEAD_FIELDS.AI_ATTRIBUTES_DETAIL] = attributeBreakdown;
    if (auFlag !== null) fields[LEAD_FIELDS.AU] = !!auFlag;
    // Note: "Yes" is a legacy string value from Airtable, not a field constant we control
    if (ai_excluded_val !== null) fields[LEAD_FIELDS.AI_EXCLUDED] = (ai_excluded_val === "Yes" || ai_excluded_val === true);
    if (exclude_details_val !== null) fields[LEAD_FIELDS.EXCLUDE_DETAILS] = exclude_details_val;

    let existing = await findExistingLeadByUrl(airtableBase, finalUrl);
    if (!existing.length) {
        const other = await findExistingLeadByOtherAddress(airtableBase, originalLeadData, finalUrl).catch((e) => {
            logger.warn(`leadService/upsertLead: other-address lookup failed (${e.message}) - carrying on`);
            return { records: [] };
        });
        if (other.records.length) {
            existing = other.records;
            logger.info(`leadService/upsertLead: ${finalUrl} is lead ${existing[0].id} under its other LinkedIn address (${other.slug}) - updating that lead, not making a second one`);
        }
    }

    // SKELETON COVER (2026-09-04, see services/skeletonLeads.js). A person the coach MET can be
    // filed with a name + email and NO LinkedIn URL. The URL lookup above cannot see such a
    // record, so without this a Linked Helper arrival of the same person would breed a duplicate.
    //   same email  -> ADOPT the skeleton (update in place; the URL + profile fill in, and it is
    //                  queued for scoring now that it has an About section).
    //   same name   -> never merge on our own; create normally and log it - the New Leads page
    //                  offers the coach a one-click combine ("Possible match").
    let adoptedSkeleton = false;
    if (!existing.length) {
        const skeletonLeads = require('./skeletonLeads');
        const incomingEmail = String(fields[LEAD_FIELDS.EMAIL] || '').trim().toLowerCase();
        if (incomingEmail) {
            const sk = await skeletonLeads.findSkeletonByEmail(airtableBase, incomingEmail).catch((e) => {
                logger.warn(`leadService/upsertLead: skeleton-by-email lookup failed (${e.message}) - creating normally`);
                return null;
            });
            if (sk) {
                existing = [sk];
                adoptedSkeleton = true;
                logger.info(`leadService/upsertLead: adopting skeleton ${sk.id} (same email ${incomingEmail}, no URL on record) for ${finalUrl}`);
            }
        }
        if (!adoptedSkeleton && cleanFirstName && cleanLastName) {
            const named = await skeletonLeads.findSkeletonsByName(airtableBase, cleanFirstName, cleanLastName).catch(() => []);
            if (named.length) {
                logger.info(`leadService/upsertLead: possible match - "${cleanFirstName} ${cleanLastName}" arriving from Linked Helper shares a name with URL-less record(s) ${named.map((r) => r.id).join(', ')}; creating normally, the New Leads page will offer to combine them`);
            }
        }
    }

    let recordId;

    if (existing.length) {
        isNewLead = false;
        logger.info(`leadService/upsertLead: Updating existing lead ${finalUrl} (ID: ${existing[0].id})`);
        // An adopted skeleton has never had an About section to score - queue it now, unless the
        // webhook already said what its scoring status should be.
        if (adoptedSkeleton && fields[LEAD_FIELDS.SCORING_STATUS] === undefined) {
            fields[LEAD_FIELDS.SCORING_STATUS] = SCORING_STATUS_VALUES.NOT_SCORED;
        }
        // NEVER PROFILED (Guy, 27 Nov 2026): a lead made by hand or from a contact ("Make this contact
        // a lead") has no profile and no scoring status. When Linked Helper first sends its profile
        // the person is already a 1st-degree connection, so the webhook passes no status and the lead
        // used to sit unscored for ever. Queue it - only when it has never had a profile AND has no
        // status of its own (a Scored / Skipped / Manually Excluded lead is never touched).
        if (neverProfiledWantsScoring(existing[0].fields, fields)) {
            fields[LEAD_FIELDS.SCORING_STATUS] = SCORING_STATUS_VALUES.NOT_SCORED;
            logger.info(`leadService/upsertLead: ${existing[0].id} had no profile until now - queued for scoring`);
        }
        // For "Date Connected", update if:
        // 1. We have a new connection date from the webhook, OR
        // 2. Status is now "Connected" but there's no existing date
        // No date in this arrival = say nothing about the date: an existing one is never cleared, and a
        // blank one is never filled with today (see the field build above - Guy, 27 Nov 2026).
        if (!fields[LEAD_FIELDS.DATE_CONNECTED]) {
            delete fields[LEAD_FIELDS.DATE_CONNECTED];
            if (currentConnectionStatus === CONNECTION_STATUS_VALUES.CONNECTED && !existing[0].fields[LEAD_FIELDS.DATE_CONNECTED]) {
                logger.info(`leadService/upsertLead: ${existing[0].id} is a connection but Linked Helper sent no connected date - left blank for the real date to fill`);
            }
        }

        // MANUAL-CORRECTION GUARD (2026-08-20): a refresh scrape that carries NO location/email/phone
        // must never blank a value a human filed (wingguy_update_lead / the Portal). An empty string
        // here means "LinkedIn showed nothing", not "clear the field" — drop empties on UPDATE only
        // (creates are unaffected: empty-on-create is already empty).
        for (const guarded of [LEAD_FIELDS.LOCATION, LEAD_FIELDS.EMAIL, LEAD_FIELDS.PHONE]) {
            if (fields[guarded] === "") delete fields[guarded];
        }

        // A lead that already has a campaign keeps it when the catch-all "My own connections"
        // campaign sends the same person (services/leadCampaign.js keepRealCampaign).
        const kept = leadCampaign.keepRealCampaign(existing[0].fields, originalLeadData);
        if (kept) {
            delete fields[leadCampaign.FIELD];
            fields[LEAD_FIELDS.RAW_PROFILE_DATA] = JSON.stringify(kept.raw);
            logger.info(`leadService/upsertLead: ${existing[0].id} arrived from a catch-all campaign but keeps its campaign "${kept.name}"`);
        }

        // Validate field names before sending to Airtable
        const validatedFields = createValidatedObject(fields);
        await writeLeadFields((f) => airtableBase(CLIENT_TABLES.LEADS).update(existing[0].id, f), validatedFields);
        recordId = existing[0].id; 
    } else {
        isNewLead = true;
        // If it's a new record, and scoringStatus wasn't explicitly set to "To Be Scored" (e.g. it was undefined)
        // default it to "To Be Scored".
        if (fields[LEAD_FIELDS.SCORING_STATUS] === undefined) {
            fields[LEAD_FIELDS.SCORING_STATUS] = SCORING_STATUS_VALUES.NOT_SCORED;
        }
        if (!fields[LEAD_FIELDS.DATE_CONNECTED]) {
            delete fields[LEAD_FIELDS.DATE_CONNECTED];
            if (currentConnectionStatus === CONNECTION_STATUS_VALUES.CONNECTED) {
                logger.info(`leadService/upsertLead: new lead ${finalUrl} is a connection but Linked Helper sent no connected date - left blank for the real date to fill`);
            }
        }
        // REMOVED: System Notes field - not all client bases have this field (e.g., Dean Hobin)
        // This was causing "Unknown field name: 'System Notes'" errors
        // The field is not critical for lead creation, so we're omitting it for compatibility
        logger.info(`leadService/upsertLead: Creating new lead ${finalUrl}`);
        
        // Validate field names before sending to Airtable (filters out fields that don't exist in client's base)
        const validatedFields = createValidatedObject(fields);
        const createdRecords = await writeLeadFields((f) => airtableBase(CLIENT_TABLES.LEADS).create([{ fields: f }]), validatedFields);
        recordId = createdRecords[0].id; 
    }
    
    // Track metrics if tracking info is provided
    if (trackingInfo && finalScore !== null) {
        isScored = true;
        
        // Extract token usage if available (from the AI service)
        if (attribute_reasoning_obj && attribute_reasoning_obj._tokenUsage) {
            tokenUsage = attribute_reasoning_obj._tokenUsage.totalTokens || 0;
        }
        
        try {
            // Update run metrics with this lead's information
            if (trackingInfo.runId && trackingInfo.clientId) {
                const updates = {
                    [CLIENT_RUN_FIELDS.PROFILES_SCORED]: 1, // Increment by one for this lead
                    [CLIENT_RUN_FIELDS.PROFILE_SCORING_TOKENS]: tokenUsage
                };
                
                logger.info(`leadService/upsertLead: Updating run metrics for client ${trackingInfo.clientId} - Lead ${finalUrl} scored (tokens: ${tokenUsage})`);
                await airtableService.updateClientRun(trackingInfo.runId, trackingInfo.clientId, updates);
            }
        } catch (metricError) {
            logger.error(`leadService/upsertLead: Failed to update run metrics: ${metricError.message}`);
            // Continue execution even if metrics update fails
    logCriticalError(metricError, { operation: 'unknown' }).catch(() => {});
        }
    }
    
    return recordId;
}

/**
 * Track lead processing metrics for batch operations
 * @param {string} runId - The run ID
 * @param {string} clientId - The client ID
 * @param {Object} metrics - Metrics to track (profiles, tokens, etc.)
 */
async function trackLeadProcessingMetrics(runId, clientId, metrics) {
    if (!runId || !clientId) {
        logger.warn('leadService/trackLeadProcessingMetrics: Missing required tracking information');
        return { success: false, reason: 'missing_parameters' };
    }
    
    try {
        logger.info(`leadService/trackLeadProcessingMetrics: Updating metrics for client ${clientId} in run ${runId}`);
        
        // Use our new safeUpdateMetrics function for consistent handling
        const updateResult = await safeUpdateMetrics({
            runId,
            clientId,
            processType: 'lead_scoring',
            metrics,
            options: {
                isStandalone: false, // Lead scoring is never standalone
                logger: console,
                source: 'lead_processing_metrics'
            }
        });
        
        return updateResult;
    } catch (error) {
        logger.error(`leadService/trackLeadProcessingMetrics: Failed to update metrics: ${error.message}`);
    logCriticalError(error, { operation: 'unknown' }).catch(() => {});
        return { 
            success: false, 
            error: error.message,
            reason: 'update_error'
        };
    }
}

module.exports = {
    upsertLead,
    findExistingLeadByUrl,
    otherLinkedinSlugs,
    findExistingLeadByOtherAddress,
    neverProfiledWantsScoring,
    trackLeadProcessingMetrics
};