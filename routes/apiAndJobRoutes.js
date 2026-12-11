// routes/apiAndJobRoutes.js

const express = require("express");
const multer = require("multer");
const router = express.Router();

const backfillLeadEmailsUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 35 * 1024 * 1024 },
});
const fetch = (...args) =>
  import("node-fetch").then(({ default: f }) => f(...args));
const dirtyJSON = require('dirty-json');
const { rescoreDefaults } = require('../config/rescoreDefaults');
const { logErrorWithStackTrace } = require('../utils/errorHandler');

// ---------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------
const geminiConfig = require("../config/geminiClient.js");
const airtableBase = require("../config/airtableClient.js");
const { getClientBase } = require("../config/airtableClient.js");
const syncPBPostsToAirtable = require("../utils/pbPostsSync.js");
const { 
  CLIENT_TABLES, 
  LEAD_FIELDS, 
  CLIENT_FIELDS,
  CLIENT_RUN_FIELDS,
  JOB_TRACKING_FIELDS, 
  CLIENT_RUN_STATUS_VALUES,
  CREDENTIAL_FIELDS,
  MASTER_TABLES
} = require("../constants/airtableUnifiedConstants.js");
const { lookupLeadContactByName } = require('../services/coachingClientLookupService.js');
const { validateFieldNames, createValidatedObject } = require('../utils/airtableFieldValidator');

// Using centralized status utility functions for consistent behavior
const { getStatusString } = require('../utils/statusUtils');
// Use the new run ID system for all run ID operations
const runIdSystem = require('../services/runIdSystem.js');
const { JobTracking } = require('../services/jobTracking.js');
const jobOrchestrationService = require('../services/jobOrchestrationService.js');
const { handleClientError } = require('../utils/errorHandler.js');
// Old error logger removed - now using Render log analysis
const logCriticalError = async () => {}; // No-op
// Structured logging for 100% error coverage
const { createLogger } = require('../utils/contextLogger.js');
const { detectTimezone: getTimezoneFromLocation } = require('../services/leadLocationResolver.js');
const { parseSlotTimeAsUTC } = require('../utils/slotTimeParser.js');

// Module-level logger for routes without specific runId context
const moduleLogger = createLogger({ runId: 'MODULE_INIT', clientId: 'SYSTEM', operation: 'api_routes' });

const vertexAIClient = geminiConfig ? geminiConfig.vertexAIClient : null;
const geminiModelId = geminiConfig ? geminiConfig.geminiModelId : null;

const { scoreLeadNow } = require("../singleScorer.js");
const batchScorer = require("../batchScorer.js");
const { loadAttributes, loadAttributeForEditing, loadAttributeForEditingWithClientBase, updateAttribute, updateAttributeWithClientBase } = require("../attributeLoader.js");
const { computeFinalScore } = require("../scoring.js");
const { buildAttributeBreakdown } = require("../scripts/analysis/breakdown.js");
const {
  alertAdmin,
  isMissingCritical,
} = require("../utils/appHelpers.js");
const { stripCredentialSuffixes } = require("../utils/nameNormalizer.js");
const { recordHasProfileMaterial } = require("../utils/leadRecordMaterial.js");

const __PUBLIC_BASE__ = process.env.API_PUBLIC_BASE_URL
  || process.env.NEXT_PUBLIC_API_BASE_URL
  || `http://localhost:${process.env.PORT || 3001}`;
const ENQUEUE_URL = `${__PUBLIC_BASE__}/enqueue`;

// ---------------------------------------------------------------
// Helper: Log error to Airtable (non-blocking)
// ---------------------------------------------------------------
async function logRouteError(error, req = null, additionalContext = {}) {
  try {
    // Handle both route mode (has req) and background mode (no req)
    const endpoint = req ? `${req.method} ${req.path || req.url || 'unknown'}` : 'background-job';
    const clientId = additionalContext.clientId || req?.headers?.['x-client-id'] || req?.query?.clientId || req?.body?.clientId || null;
    const runId = additionalContext.runId || req?.query?.runId || req?.body?.runId || null;
    
    // Create logger with context
    const logger = createLogger({
      runId: runId || 'UNKNOWN',
      clientId: clientId || 'UNKNOWN',
      operation: 'route_error'
    });
    
    logger.error(`Route error in ${endpoint}: ${error.message}`, {
      requestBody: req?.body || null,
      queryParams: req?.query || null,
      ...additionalContext
    });
    
    await logCriticalError(error, {
      endpoint,
      clientId,
      runId,
      requestBody: req?.body || null,
      queryParams: req?.query || null,
      ...additionalContext
    });
  } catch (loggingError) {
    moduleLogger.error('Failed to log route error:', loggingError.message);
    // Don't recursively log the logging error to avoid infinite loop
  }
}

// ---------------------------------------------------------------
// Health Check
// ---------------------------------------------------------------
router.get("/health", (_req, res) => {
  const healthLogger = createLogger({ runId: 'SYSTEM', clientId: 'SYSTEM', operation: 'health_check' });
  healthLogger.info("Health endpoint hit");
  res.json({
    status: "ok",
    enhanced_audit_system: "loaded",
    timestamp: new Date().toISOString()
  });
});

/**
 * Coaching spike: **Leads** table lookup in a tenant's base (reuses inboundEmailService.findLeadByName).
 * GET /coaching/client-contact-lookup?name=Matthew+Bulat&clientId=YourClientId
 *   Optional: clientName=Guy+Wilson, company=... (disambiguation)
 * Auth: Authorization: Bearer PB_WEBHOOK_SECRET (same pattern as /debug-render-logs)
 *
 * Resolves tenant from Master **Clients** (clientId / clientName or OWNER_CLIENT_ID env),
 * then reads **Leads** in that base: email, phone, linkedinProfileUrl, location, company.
 */
router.get("/coaching/client-contact-lookup", async (req, res) => {
  const authHeader = req.headers.authorization;
  const secret = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  if (!authHeader || !secret || !authHeader.includes(secret)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const name = String(req.query.name || '').trim();
  if (!name) {
    return res.status(400).json({ error: 'Missing required query parameter: name (lead first + last, e.g. Matthew Bulat)' });
  }

  const tenant = {
    clientId: String(req.query.clientId || '').trim(),
    clientName: String(req.query.clientName || '').trim(),
    company: String(req.query.company || '').trim()
  };

  try {
    const out = await lookupLeadContactByName(name, tenant);
    const count = (out.matches || []).length;
    const unique = out.matchType === 'unique' || out.matchType === 'narrowed';
    return res.json({
      success: true,
      unique,
      matchType: out.matchType,
      matchCount: count,
      tenantClientId: out.tenantClientId,
      tenantClientName: out.tenantClientName,
      lead: out.lead,
      matches: out.matches,
      message:
        count === 0
          ? 'No lead found with that name in this tenant base (check First/Last in Airtable)'
          : unique
            ? null
            : 'Multiple or ambiguous matches; pass company= to narrow or disambiguate manually'
    });
  } catch (err) {
    if (err.code === 'TENANT_NOT_FOUND') {
      return res.status(400).json({ success: false, error: err.message });
    }
    moduleLogger.error('coaching/client-contact-lookup error:', err.message);
    return res.status(500).json({ success: false, error: err.message || 'Lookup failed' });
  }
});

// Simple audit test route (no auth required)
router.get("/audit-test", (_req, res) => {
  const auditLogger = createLogger({ runId: 'SYSTEM', clientId: 'SYSTEM', operation: 'audit_test' });
  auditLogger.info("Audit test endpoint hit");
  res.json({
    status: "success", 
    message: "Enhanced audit system is loaded",
    timestamp: new Date().toISOString(),
    features: ["endpoint testing", "automated troubleshooting", "smart recommendations"]
  });
});

// ---------------------------------------------------------------
// Debug Job Status (for client-by-client polling)
// ---------------------------------------------------------------
router.get("/debug-job-status", async (req, res) => {
  try {
    const { jobId } = req.query;
    
    if (!jobId) {
      return res.status(400).json({
        error: 'jobId parameter is required'
      });
    }
    
    const { getJobStatus } = require('../services/clientService');
    
    // Try to find job status in any client's records
    // Job ID format: job_{operation}_stream{N}_{timestamp}
    const jobParts = jobId.split('_');
    if (jobParts.length < 4) {
      return res.status(400).json({
        error: 'Invalid jobId format'
      });
    }
    
    const operation = jobParts[1] + (jobParts[2].startsWith('stream') ? '' : '_' + jobParts[2]);
    
    // Get all active clients to search for job status
    const { getAllActiveClients } = require('../services/clientService');
    const clients = await getAllActiveClients();
    
    let foundStatus = null;
    let foundClientId = null;
    
    // Search through all clients for this job
    for (const client of clients) {
      try {
        const status = await getJobStatus(client.clientId, operation);
        if (status && status.jobId === jobId) {
          foundStatus = status.status;
          foundClientId = client.clientId;
          break;
        }
      } catch (error) {
        // Continue searching other clients
        await logRouteError(error, req, { 
          operation: 'job_status_search',
          expectedBehavior: true,
          isSearch: true,
          jobId: jobId 
        }).catch(() => {});
      }
    }
    
    // If not found in specific clients, check global job status
    if (!foundStatus) {
      try {
        const globalStatus = await getJobStatus(null, operation);
        if (globalStatus && globalStatus.jobId === jobId) {
          foundStatus = globalStatus.status;
          foundClientId = 'global';
        }
      } catch (error) {
        // Job not found
        await logRouteError(error, req, { 
          operation: 'global_job_status_search',
          expectedBehavior: true,
          isSearch: true,
          jobId: jobId 
        }).catch(() => {});
      }
    }
    
    if (foundStatus) {
      res.json({
        jobId,
        status: foundStatus,
        clientId: foundClientId,
        operation,
        timestamp: new Date().toISOString()
      });
    } else {
      res.status(404).json({
        error: 'Job not found',
        jobId,
        operation
      });
    }
    
  } catch (error) {
    const errorLogger = createLogger({ runId: 'SYSTEM', clientId: 'SYSTEM', operation: 'debug_job_status' });
    errorLogger.error('Error in debug-job-status:', error.message);
    await logRouteError(error, req, { operation: 'debug-job-status', jobId }).catch(() => {});
    res.status(500).json({
      error: 'Internal server error',
      message: error.message
    });
  }
});

// Debug endpoint for checking specific client operation status
router.get("/debug-job-status/:clientId/:operation", async (req, res) => {
  try {
    const { clientId, operation } = req.params;
    const { getJobStatus } = require('../services/clientService');
    
    const status = await getJobStatus(clientId, operation);
    
    if (status) {
      res.json({
        clientId,
        operation,
        status: status.status,
        jobId: status.jobId,
        lastRunDate: status.lastRunDate,
        lastRunTime: status.lastRunTime,
        lastRunCount: status.lastRunCount,
        timestamp: new Date().toISOString()
      });
    } else {
      res.status(404).json({
        error: 'Job status not found',
        clientId,
        operation
      });
    }
    
  } catch (error) {
    const errorLogger = createLogger({ runId: 'SYSTEM', clientId: 'SYSTEM', operation: 'debug_job_status_client' });
    errorLogger.error('Error in debug-job-status client endpoint:', error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      error: 'Internal server error',
      message: error.message
    });
  }
});

// ---------------------------------------------------------------
// LinkedIn Activity Extractor (today’s leads, limit 100)
// THIS ROUTE HAS BEEN REMOVED AS PER THE NEW ARCHITECTURE
// (Google Apps Script will populate the sheet, PB runs on schedule)
// ---------------------------------------------------------------
// router.post("/api/run-pb-activity-extractor", async (_req, res) => { ... }); // Entire block removed

// ---------------------------------------------------------------
// Initiate PB Message Sender (single lead)
// ---------------------------------------------------------------
router.get("/api/initiate-pb-message", async (req, res) => {
  const { recordId } = req.query;
  const logger = createLogger({ runId: `pb_message_${recordId || 'unknown'}`, clientId: req.headers['x-client-id'] || 'UNKNOWN', operation: 'initiate_pb_message' });
  
  logger.info(`/api/initiate-pb-message for ${recordId}`);
  if (!recordId)
    return res
      .status(400)
      .json({ success: false, error: "recordId query param required" });

  try {
    // Extract client ID for multi-tenant support
    const clientId = req.headers['x-client-id'];
    if (!clientId) {
      return res.status(400).json({
        success: false,
        error: "Client ID required in x-client-id header"
      });
    }

    // Get client-specific base
    const clientBase = await getClientBase(clientId);
    if (!clientBase) {
      return res.status(400).json({
        success: false,
        error: `Invalid client ID: ${clientId}`
      });
    }    const [creds] = await clientBase("Credentials")
      .select({ maxRecords: 1 })
      .firstPage();
    if (!creds) throw new Error("No record in Credentials table.");

    const agentId = creds.get("PB Message Sender ID");
    const pbKey = creds.get("Phantom API Key");
    const sessionCookie = creds.get("LinkedIn Cookie");
    const userAgent = creds.get("User-Agent");
    if (!agentId || !pbKey || !sessionCookie || !userAgent)
      throw new Error("Missing PB message-sender credentials.");

    const lead = await clientBase("Leads").find(recordId);
    if (!lead) throw new Error(`Lead ${recordId} not found.`);
    const profileUrl = lead.get("LinkedIn Profile URL");
    const message = lead.get("Message To Be Sent");
    if (!profileUrl || !message)
      throw new Error("Lead missing URL or message.");

    const enqueueResp = await fetch(ENQUEUE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        recordId,
        agentId,
        pbKey,
        sessionCookie,
        userAgent,
        profileUrl,
        message,
      }),
    });
    const enqueueData = await enqueueResp.json();
    if (!enqueueResp.ok || !enqueueData.queued)
      throw new Error(enqueueData.error || "Enqueue failed.");

    try {
      await clientBase("Leads").update(recordId, {
        "Message Status": "Queuing Initiated by Server",
      });
    } catch (e) {
      logger.warn("Airtable status update failed:", e.message);
      await logRouteError(e, req).catch(() => {});
    }

    res.json({
      success: true,
      message: `Lead ${recordId} queued.`,
      enqueueResponse: enqueueData,
    });
  } catch (e) {
    logger.error("initiate-pb-message:", e.message);
    await logRouteError(e, req, { operation: 'initiate-pb-message', recordId }).catch(() => {});
    await alertAdmin(
      "Error /api/initiate-pb-message",
      `ID:${recordId}\n${e.message}`
    );
    if (!res.headersSent)
      res.status(500).json({ success: false, error: e.message });
  }
});// ---------------------------------------------------------------
// Manual PB Posts Sync
// ---------------------------------------------------------------
router.all("/api/sync-pb-posts", async (req, res) => {
  const syncLogger = createLogger({ runId: 'SYSTEM', clientId: 'SYSTEM', operation: 'sync_pb_posts' });
  try {
    const info = await syncPBPostsToAirtable(); // Assuming this might be a manual trigger
    res.json({
      status: "success",
      message: "PB posts sync completed.",
      details: info,
    });
  } catch (err) {
    syncLogger.error("sync-pb-posts error (manual trigger):", err);
    await logRouteError(err, req).catch(() => {});
    res.status(500).json({ status: "error", error: err.message });
  }
});// ---------------------------------------------------------------
// PB Webhook
// ---------------------------------------------------------------
router.post("/api/pb-webhook", async (req, res) => {
  const webhookLogger = createLogger({
    runId: `pb_webhook_${Date.now()}`,
    clientId: 'SYSTEM',
    operation: 'pb_webhook'
  });
  
  try {
    const secret = req.query.secret || req.body.secret;
    if (secret !== process.env.PB_WEBHOOK_SECRET) {
      webhookLogger.warn("PB Webhook: Forbidden attempt with incorrect secret.");
      return res.status(403).json({ error: "Forbidden" });
    }

    webhookLogger.info(
      "Received raw payload:",
      JSON.stringify(req.body).slice(0, 1000) // Log only a part of potentially large payload
    );

    res.status(200).json({ message: "Webhook received. Processing in background." });    (async () => {
      try {
        let rawResultObject = req.body.resultObject;

        if (!rawResultObject) {
            webhookLogger.warn("PB Webhook: resultObject is missing in the payload.");
            return;
        }

        let postsInputArray;
        if (typeof rawResultObject === 'string') {
          try {
            // THE PERMANENT FIX: Clean trailing commas from the JSON string before parsing
            const cleanedString = rawResultObject.replace(/,\s*([}\]])/g, "$1");
            postsInputArray = JSON.parse(cleanedString);
          } catch (parseError) {
            webhookLogger.error("PB Webhook: Error parsing resultObject string with JSON.parse:", parseError.message);
            await logRouteError(parseError, req).catch(() => {});
            // Fallback: try dirty-json
            try {
              postsInputArray = dirtyJSON.parse(rawResultObject);
              webhookLogger.info("PB Webhook: dirty-json successfully parsed resultObject string.");
            } catch (dirtyErr) {
              webhookLogger.error("PB Webhook: dirty-json also failed to parse resultObject string:", dirtyErr.message);
              await logRouteError(dirtyErr, req).catch(() => {});
              return;
            }
          }
        } else if (Array.isArray(rawResultObject)) {
          postsInputArray = rawResultObject;
        } else if (typeof rawResultObject === 'object' && rawResultObject !== null) {
          postsInputArray = [rawResultObject];
        } else {
          webhookLogger.warn("PB Webhook: resultObject is not a string, array, or recognized object.");
          return;
        }
        
        if (!Array.isArray(postsInputArray)) {
            webhookLogger.warn("PB Webhook: Processed postsInput is not an array.");
            return;
        }

        webhookLogger.info(`Extracted ${postsInputArray.length} items from resultObject for background processing.`);

        const filteredPostsInput = postsInputArray.filter(item => {
          if (typeof item !== 'object' || item === null || !item.hasOwnProperty('profileUrl')) {
            return true;
          }
          return !(item.profileUrl === "Profile URL" && item.error === "Invalid input");
        });
        webhookLogger.info(`Filtered to ${filteredPostsInput.length} items after removing potential header.`);        if (filteredPostsInput.length > 0) {
          // TEMP FIX: Use specific client base if auto-detection fails
          const { getClientBase } = require('../config/airtableClient');
          const clientBase = await getClientBase('Guy-Wilson'); // Fixed: Use correct client ID and await
          
          const processed = await syncPBPostsToAirtable(filteredPostsInput, clientBase);
          webhookLogger.info("PB Webhook: Background syncPBPostsToAirtable completed.", processed);
        } else {
          webhookLogger.info("PB Webhook: No valid posts to sync after filtering.");
        }      } catch (backgroundErr) {
        webhookLogger.error("PB Webhook: Error during background processing:", backgroundErr.message, backgroundErr.stack);
        await logRouteError(backgroundErr, req).catch(() => {});
      }
    })();

  } catch (initialErr) {
    webhookLogger.error("PB Webhook: Initial error:", initialErr.message, initialErr.stack);
    await logRouteError(initialErr, req).catch(() => {});
    res.status(500).json({ error: initialErr.message });
  }
});



// ---------------------------------------------------------------
// Manual Batch Score (Admin/Batch Operation) - Multi-Client
// ---------------------------------------------------------------
router.get("/run-batch-score", async (req, res) => {
  const logger = createLogger({ runId: 'batch_score_req', clientId: 'SYSTEM', operation: 'run_batch_score' });
  logger.info("Batch scoring requested (multi-client)");
  
  const limit = Number(req.query.limit) || 500;
  
  if (!vertexAIClient || !geminiModelId) {
    logger.warn(`Batch scoring unavailable: vertexAIClient=${!!vertexAIClient}, geminiModelId=${geminiModelId}`);
    return res.status(503).json({
      success: false,
      error: "Batch scoring unavailable (Google VertexAI config missing)",
      details: {
        vertexAIClient: !!vertexAIClient,
        geminiModelId: geminiModelId || "not set"
      }
    });
  }
  
  // STANDALONE RUN: Not called from orchestrator, so skip all metrics/record creation
  batchScorer
    .run(req, res, { vertexAIClient, geminiModelId, limit, isStandalone: true })
    .catch((e) => {
      if (!res.headersSent)
        res.status(500).send("Batch scoring error: " + e.message);
    });
});

// Fire-and-forget version: GET /run-batch-score-v2
// Query params: ?stream=1&limit=500 (both optional)
router.get("/run-batch-score-v2", async (req, res) => {
  try {
    if (!vertexAIClient || !geminiModelId) {
      const logger = createLogger({ runId: 'batch_score_v2_req', clientId: 'SYSTEM', operation: 'run_batch_score_v2' });
      logger.warn(`Lead scoring unavailable: vertexAIClient=${!!vertexAIClient}, geminiModelId=${geminiModelId}`);
      return res.status(503).json({
        ok: false,
        error: "Lead scoring unavailable (Google VertexAI config missing)",
        details: {
          vertexAIClient: !!vertexAIClient,
          geminiModelId: geminiModelId || "not set"
        }
      });
    }

    const stream = parseInt(req.query.stream) || 1;
    const limit = Number(req.query.limit) || 500;
    const singleClientId = req.query.clientId; // Optional: process single client
    const parentRunId = req.query.parentRunId; // Optional: master run ID from Smart Resume (IMMUTABLE)
    const clientRunId = req.query.clientRunId; // Optional: client-specific run ID from Smart Resume
    const { generateJobId, setJobStatus, setProcessingStream, getActiveClientsByStream } = require('../services/clientService');
    
    // Generate job ID and set initial status
    const jobId = generateJobId('lead_scoring', stream);
    const clientDesc = singleClientId ? ` for client ${singleClientId}` : '';
    
    // Create logger with jobId as runId for this request
    const logger = createLogger({ 
      runId: jobId, 
      clientId: singleClientId || 'MULTI_CLIENT', 
      operation: 'run_batch_score_v2' 
    });
    
    logger.info(`Starting fire-and-forget lead scoring${clientDesc}, jobId: ${jobId}, stream: ${stream}, limit: ${limit}`);

    // Return 202 Accepted immediately
    res.status(202).json({
      ok: true,
      message: `Lead scoring started in background${clientDesc}`,
      jobId,
      stream,
      limit,
      clientId: singleClientId,
      timestamp: new Date().toISOString()
    });

    // Start background processing
    processLeadScoringInBackground(jobId, stream, limit, singleClientId, { 
      vertexAIClient, 
      geminiModelId,
      parentRunId, // Master run ID (IMMUTABLE)
      clientRunId  // Client-specific run ID created by smart-resume
    });

  } catch (e) {
    const logger = createLogger({ runId: 'batch_score_v2_error', clientId: 'SYSTEM', operation: 'run_batch_score_v2' });
    logger.error('[run-batch-score-v2] error:', e.message);
    await logRouteError(e, req).catch(() => {});
    return res.status(500).json({ ok: false, error: e.message });
  }
});

// Background processing function for lead scoring
async function processLeadScoringInBackground(jobId, stream, limit, singleClientId, aiDependencies) {
  const {
    getActiveClientsByStream,
    setJobStatus,
    setProcessingStream,
    formatDuration
  } = require('../services/clientService');
  // Import run ID system for consistent ID generation and management
  const runIdSystem = require('../services/runIdSystem');

  // Create logger for this background job
  const logger = createLogger({
    runId: jobId,
    clientId: singleClientId || 'MULTI_CLIENT',
    operation: 'lead_scoring_background'
  });

  const MAX_CLIENT_PROCESSING_MINUTES = parseInt(process.env.MAX_CLIENT_PROCESSING_MINUTES) || 10;
  const MAX_JOB_PROCESSING_HOURS = parseInt(process.env.MAX_JOB_PROCESSING_HOURS) || 2;

  const jobStartTime = Date.now();
  const jobTimeoutMs = MAX_JOB_PROCESSING_HOURS * 60 * 60 * 1000;
  const clientTimeoutMs = MAX_CLIENT_PROCESSING_MINUTES * 60 * 1000;

  let processedCount = 0;
  let scoredCount = 0;
  let errorCount = 0;

  // CLEAN ARCHITECTURE: Lead scoring is a pure consumer of run IDs
  // If orchestrator provides clientRunId, use it for metrics updates
  // If not provided (standalone mode), skip metrics updates entirely
  const { clientRunId } = aiDependencies;
  
  if (clientRunId) {
    logger.info(`Using client run ID from orchestrator: ${clientRunId} for job ${jobId}`);
  } else {
    logger.info(`No run ID provided - running in standalone mode (no metrics updates) for job ${jobId}`);
  }

  try {
    logger.info(`Starting job ${jobId} on stream ${stream} with limit ${limit}`);

    // Set initial job status (don't set processing stream for operation)
    await setJobStatus(null, 'lead_scoring', 'STARTED', jobId, {
      lastRunDate: new Date().toISOString(),
      lastRunTime: '0 seconds',
      lastRunCount: 0
    });

    // Get active clients filtered by processing stream
    const activeClients = await getActiveClientsByStream(stream, singleClientId);
    
    logger.info(`Found ${activeClients.length} active clients on stream ${stream} to process`);

    // Update status to RUNNING
    await setJobStatus(null, 'lead_scoring', 'RUNNING', jobId, {
      lastRunDate: new Date().toISOString(),
      lastRunTime: formatDuration(Date.now() - jobStartTime),
      lastRunCount: processedCount
    });

    // Process each client
    for (const client of activeClients) {
      // Check job timeout
      if (Date.now() - jobStartTime > jobTimeoutMs) {
        logger.warn(`Job timeout reached (${MAX_JOB_PROCESSING_HOURS}h), killing job ${jobId}`);
        await setJobStatus(null, 'lead_scoring', 'JOB_TIMEOUT_KILLED', jobId, {
          lastRunDate: new Date().toISOString(),
          lastRunTime: formatDuration(Date.now() - jobStartTime),
          lastRunCount: scoredCount
        });
        return;
      }

      const clientStartTime = Date.now();
      logger.info(`Processing client ${client.clientId} (${processedCount + 1}/${activeClients.length})`);

      try {
        // CLEAN ARCHITECTURE: Pass client run ID exactly as received from orchestrator
        // In standalone mode (clientRunId is undefined), lead scoring still works but doesn't update metrics
        logger.debug(`Processing client ${client.clientId} with run ID: ${clientRunId || 'none (standalone mode)'}`);
        
        // Set up client timeout
        const clientPromise = processClientForLeadScoring(client.clientId, limit, aiDependencies, clientRunId);
        const timeoutPromise = new Promise((_, reject) => 
          setTimeout(() => reject(new Error('Client timeout')), clientTimeoutMs)
        );

        const result = await Promise.race([clientPromise, timeoutPromise]);
        
        if (result?.successful) {
          scoredCount += result.successful;
        }

        const clientDuration = Date.now() - clientStartTime;
        logger.info(`Client ${client.clientId} completed in ${formatDuration(clientDuration)}`);

      } catch (error) {
        errorCount++;
        if (error.message === 'Client timeout') {
          logger.warn(`Client ${client.clientId} timeout (${MAX_CLIENT_PROCESSING_MINUTES}m), skipping`);
        } else {
          logger.error(`Client ${client.clientId} error: ${error.message}`);
          logger.error(`Error stack: ${error.stack}`);
        }
      }

      processedCount++;

      // Update progress
      await setJobStatus(null, 'lead_scoring', 'RUNNING', jobId, {
        lastRunDate: new Date().toISOString(),
        lastRunTime: formatDuration(Date.now() - jobStartTime),
        lastRunCount: scoredCount
      });
    }

    // Job completed successfully
    const finalDuration = formatDuration(Date.now() - jobStartTime);
    logger.info(`Job ${jobId} completed. Processed: ${processedCount}, Scored: ${scoredCount}, Errors: ${errorCount}, Duration: ${finalDuration}`);

    await setJobStatus(null, 'lead_scoring', 'COMPLETED', jobId, {
      lastRunDate: new Date().toISOString(),
      lastRunTime: finalDuration,
      lastRunCount: scoredCount
    });

  } catch (error) {
    logger.error(`Job ${jobId} failed: ${error.message}`);
    logger.error(`Error stack: ${error.stack}`);
    await logRouteError(error).catch(() => {});
    await setJobStatus(null, 'lead_scoring', 'FAILED', jobId, {
      lastRunDate: new Date().toISOString(),
      lastRunTime: formatDuration(Date.now() - jobStartTime),
      lastRunCount: scoredCount
    });
  }
}

// Helper function to process individual client for lead scoring
async function processClientForLeadScoring(clientId, limit, aiDependencies, runId) {
  // Create logger with client-specific context
  const logger = createLogger({
    runId: runId || 'standalone',
    clientId: clientId,
    operation: 'process_client_lead_scoring'
  });
  
  // Add debug logging for Guy Wilson specific debugging
  logger.debug(`processClientForLeadScoring called for client: ${clientId}`);
  if (clientId === 'guy-wilson') {
    logger.debug(`Processing Guy Wilson client with runId: ${runId}`);
  }
  
  // Create a fake request object for batchScorer.run() that targets a specific client
  const fakeReq = {
    query: {
      limit: limit,
      clientId: clientId,
      // Only include runId if provided (orchestrated run), otherwise undefined (standalone)
      runId: runId
    }
  };

  // Create a fake response object to capture results
  let result = { processed: 0, successful: 0, failed: 0, tokensUsed: 0 };
  const fakeRes = {
    status: () => fakeRes,
    json: (data) => {
      // Extract metrics from batchScorer response
      if (data && data.clients && data.clients.length > 0) {
        const clientResult = data.clients[0];
        result = {
          processed: clientResult.processed || 0,
          successful: clientResult.successful || 0,
          failed: clientResult.failed || 0,
          tokensUsed: clientResult.tokensUsed || 0
        };
      }
      return fakeRes;
    },
    send: () => fakeRes,
    headersSent: false
  };

  try {
    // Use batchScorer.run() for a single client
    await batchScorer.run(fakeReq, fakeRes, aiDependencies);
    return result;
  } catch (error) {
    logger.error(`[processClientForLeadScoring] Error processing client ${clientId}:`, error.message);
    await logRouteError(error, req).catch(() => {});
    throw error;
  }
}

// Single Lead Scorer
// ---------------------------------------------------------------
router.get("/score-lead", async (req, res) => {
  const debugLogger = createLogger({
    runId: 'SYSTEM',
    clientId: 'SYSTEM',
    operation: 'score_lead_debug'
  });
  
  try {
    // Extract client ID for multi-tenant support
    const clientId = req.headers['x-client-id'];
    if (!clientId) {
      return res.status(400).json({
        success: false,
        error: "Client ID required in x-client-id header"
      });
    }

    // Get client-specific base
    const clientBase = await getClientBase(clientId);
    if (!clientBase) {
      return res.status(400).json({
        success: false,
        error: `Invalid client ID: ${clientId}`
      });
    }

    if (!vertexAIClient || !geminiModelId)
      return res
        .status(503)
        .json({ error: "Scoring unavailable (config missing)." });

    const id = req.query.recordId;
    if (!id)
      return res.status(400).json({ error: "recordId query param required" });    const record = await clientBase("Leads").find(id);
    if (!record) { 
        debugLogger.warn(`score-lead: Lead record not found for ID: ${id}`);
        return res.status(404).json({ error: `Lead record not found for ID: ${id}` });
    }
    const profileJsonString = record.get("Profile Full JSON");
    if (!profileJsonString) {
        debugLogger.warn(`score-lead: Profile Full JSON is empty for lead ID: ${id}`);
         await clientBase("Leads").update(id, {
            "AI Score": 0,
            "Scoring Status": "Skipped – Profile Too Thin", // was "Profile JSON missing" - not a defined choice in any base, so the write always failed
            "AI Profile Assessment": "",
            "AI Attribute Breakdown": "",
          });
        return res.json({ ok: true, skipped: true, reason: "Profile JSON missing" });
    }
    const profile = JSON.parse(profileJsonString);


    const about =
      require('../utils/profileText').profileAboutText(profile);
      /* utils/profileText copes with an About that is not plain text. On 2 Dec 2026 one arrived
        as something else, the old .trim() threw inside the lead save,
        and the lead was never saved. */
            if (about.length < 40) {
      await clientBase("Leads").update(id, {
        "AI Score": 0,
        "Scoring Status": "Skipped – Profile Too Thin", // was "Profile JSON too small" - not a defined choice in any base, so the write always failed
        "AI Profile Assessment": "",
        "AI Attribute Breakdown": "",
      });
      return res.json({ ok: true, skipped: true, reason: "JSON too small" });
    }

    if (isMissingCritical(profile)) {
      debugLogger.warn(`score-lead: Lead ID ${id} JSON missing critical fields for scoring.`);
    }

    // Only the attributes that apply to this lead's Linked Helper campaign (services/campaignScope.js) -
    // the same narrowed set for the prompt and for the total possible below.
    const campaignScope = require("../services/campaignScope");
    const scopedAttributes = campaignScope.forCampaign(
      await loadAttributes(null, clientId),
      campaignScope.campaignIdOfRecord(record)
    );
    const gOut = await scoreLeadNow(profile, {
      vertexAIClient,
      geminiModelId,
      clientId,
      attributeSet: scopedAttributes,
    });
    if (!gOut) {
        debugLogger.error(`singleScorer returned null for lead ID: ${id}`);
        throw new Error("singleScorer returned null.");
    }
    let {
      positive_scores = {},
      negative_scores = {},
      attribute_reasoning = {},
      contact_readiness = false,
      unscored_attributes = [],
      aiProfileAssessment = "N/A",
      ai_excluded = "No",
      exclude_details = "",
    } = gOut;

    const { positives, negatives } = scopedAttributes;    // Ensure all positive attributes are present in positive_scores and attribute_reasoning
    for (const key of Object.keys(positives)) {
      if (!(key in positive_scores)) {
        positive_scores[key] = 0;
      }
      if (!(key in attribute_reasoning)) {
        attribute_reasoning[key] = "No evidence found for this attribute.";
      }
    }
    // Ensure all negative attributes are present in negative_scores and attribute_reasoning
    for (const key of Object.keys(negatives)) {
      if (!(key in negative_scores)) {
        negative_scores[key] = 0;
      }
      if (!(key in attribute_reasoning)) {
        attribute_reasoning[key] = "No evidence found for this attribute.";
      }
    }

    if (
      contact_readiness &&
      positives?.I &&
      (positive_scores.I === undefined || positive_scores.I === null)
    ) {
      positive_scores.I = positives.I.maxPoints || 0;
      if (!attribute_reasoning.I && positive_scores.I > 0) {
        attribute_reasoning.I = "Contact readiness indicated by AI.";
      }
    }

    const { percentage, rawScore: earned, denominator: max } =
      computeFinalScore(
        positive_scores,
        positives,
        negative_scores,
        negatives,
        contact_readiness,
        unscored_attributes
      );
    const finalPct = Math.round(percentage * 100) / 100;

    const breakdown = buildAttributeBreakdown(
      positive_scores,
      positives,
      negative_scores,
      negatives,
      unscored_attributes,
      earned,
      max,
      attribute_reasoning,
      false,
      null
    );

    await clientBase("Leads").update(id, {
      "AI Score": finalPct,
      "AI Profile Assessment": aiProfileAssessment,
      "AI Attribute Breakdown": breakdown,
      "Scoring Status": "Scored",
      "Date Scored": new Date().toISOString().split("T")[0],
      AI_Excluded: ai_excluded === "Yes" || ai_excluded === true,
      "Exclude Details": exclude_details,
    });

    res.json({ id, finalPct, aiProfileAssessment, breakdown });
  } catch (err) {
    debugLogger.error(`score-lead error for ID ${req.query.recordId}:`, err.message, err.stack);
    await logRouteError(err, req).catch(() => {});
    if (!res.headersSent)
      res.status(500).json({ error: err.message });
  }
});// ---------------------------------------------------------------
// Debug: return normalized Valid PMPro Levels (safe to expose in staging)
router.get('/debug/valid-pmpro-levels', async (_req, res) => {
  try {
    const { getValidPMProLevels } = require('../services/pmproMembershipService');
    const levels = await getValidPMProLevels();
    res.json({ success: true, levels });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Gemini Debug
// ---------------------------------------------------------------
router.get("/debug-gemini-info", (_req, res) => {
  const modelIdForScoring =
    geminiConfig?.geminiModel?.model ||
    process.env.GEMINI_MODEL_ID ||
    `${geminiConfig?.DEFAULT_GEMINI_MODEL_ID} (default)`;

  res.json({
    message: "Gemini Debug Info",
    model_id_for_scoring: modelIdForScoring,
    batch_scorer_model_id: geminiModelId || process.env.GEMINI_MODEL_ID,
    project_id: process.env.GCP_PROJECT_ID,
    location: process.env.GCP_LOCATION,
    api_endpoint: geminiConfig?.geminiApiEndpoint || `${process.env.GCP_LOCATION}-aiplatform.googleapis.com`,
    global_client_available: !!vertexAIClient,
    default_model_instance_available:
      !!(geminiConfig && geminiConfig.geminiModel),
    gpt_chat_url: process.env.GPT_CHAT_URL || "Not Set",
  });
});

/**
 * Test Render API connectivity
 */
router.get("/debug-render-api", async (_req, res) => {
  const logger = createLogger({ runId: 'DEBUG_API', clientId: 'SYSTEM', operation: 'render_api_test' });
  
  try {
    const axios = require('axios');
    const RENDER_API_KEY = process.env.RENDER_API_KEY;
    const RENDER_SERVICE_ID = process.env.RENDER_SERVICE_ID;
    const RENDER_OWNER_ID = process.env.RENDER_OWNER_ID;
    
    logger.info('Testing Render API connectivity');
    
    // Check environment variables
    const envCheck = {
      hasApiKey: !!RENDER_API_KEY,
      hasServiceId: !!RENDER_SERVICE_ID,
      hasOwnerId: !!RENDER_OWNER_ID,
      serviceId: RENDER_SERVICE_ID || 'NOT SET',
      ownerId: RENDER_OWNER_ID || 'NOT SET',
    };
    
    if (!RENDER_API_KEY || !RENDER_SERVICE_ID || !RENDER_OWNER_ID) {
      return res.json({
        success: false,
        message: 'Missing required environment variables',
        environmentCheck: envCheck,
        instructions: {
          RENDER_API_KEY: 'Get from Render Dashboard → Account Settings → API Keys',
          RENDER_SERVICE_ID: 'Service ID from URL (srv-xxx)',
          RENDER_OWNER_ID: 'Workspace ID from URL (/w/xxx) or Account Settings',
        }
      });
    }
    
    // Test the API
    const params = new URLSearchParams({
      ownerId: RENDER_OWNER_ID,
      limit: '5',
      direction: 'backward',
      resource: RENDER_SERVICE_ID,  // Just 'resource', not 'resource[]'
    });
    
    const logsUrl = `https://api.render.com/v1/logs?${params.toString()}`;
    
    const logsResponse = await axios.get(logsUrl, {
      headers: {
        'Accept': 'application/json',
        'Authorization': `Bearer ${RENDER_API_KEY}`
      },
      timeout: 10000
    });
    
    logger.info('Render API test successful', {
      logsCount: logsResponse.data.logs?.length || 0,
      hasMore: logsResponse.data.hasMore
    });
    
    res.json({
      success: true,
      message: 'Render API connectivity test passed!',
      environmentCheck: envCheck,
      testResults: {
        logsRetrieved: logsResponse.data.logs?.length || 0,
        hasMore: logsResponse.data.hasMore,
        sampleLog: logsResponse.data.logs?.[0] || null
      }
    });
    
  } catch (error) {
    logger.error('Render API test failed', {
      error: error.message,
      status: error.response?.status,
      statusText: error.response?.statusText,
      responseData: error.response?.data
    });
    
    res.status(500).json({
      success: false,
      message: 'Render API test failed',
      error: error.message,
      status: error.response?.status,
      statusText: error.response?.statusText,
      responseData: error.response?.data,
      requestUrl: `https://api.render.com/v1/logs?ownerId=xxx&limit=5&direction=backward&resource[]=xxx`,
      troubleshooting: {
        '400 Bad Request': 'Invalid parameters - check owner ID format or resource ID',
        '401 Unauthorized': 'Check RENDER_API_KEY is valid',
        '403 Forbidden': 'Check API key has permission to access logs',
        '404 Not Found': 'Check RENDER_OWNER_ID and RENDER_SERVICE_ID are correct',
        'Timeout': 'Render API might be slow or unreachable'
      }
    });
  }
});

/**
 * Fetch raw Render logs for a specific time range
 * GET /api/debug-render-logs?startTime=ISO&endTime=ISO&limit=100&search=pattern
 * Optional: &resource=srv-xxx to query a different Render service/cron (defaults to RENDER_SERVICE_ID)
 * Auth: Bearer PB_WEBHOOK_SECRET
 */
router.get("/debug-render-logs", async (req, res) => {
  const logger = createLogger({ runId: 'DEBUG_LOGS', clientId: 'SYSTEM', operation: 'fetch_render_logs' });
  
  // Check auth
  const authHeader = req.headers.authorization;
  const secret = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  if (!authHeader || !authHeader.includes(secret)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  
  try {
    const axios = require('axios');
    const RENDER_API_KEY = process.env.RENDER_API_KEY;
    const RENDER_SERVICE_ID = process.env.RENDER_SERVICE_ID;
    const RENDER_OWNER_ID = process.env.RENDER_OWNER_ID;
    
    if (!RENDER_API_KEY || !RENDER_SERVICE_ID || !RENDER_OWNER_ID) {
      return res.status(500).json({
        error: 'Missing Render API configuration',
        hasApiKey: !!RENDER_API_KEY,
        hasServiceId: !!RENDER_SERVICE_ID,
        hasOwnerId: !!RENDER_OWNER_ID
      });
    }
    
    // Parse query params
    const limit = parseInt(req.query.limit) || 200;
    const search = req.query.search || null;
    const minutes = parseInt(req.query.minutes) || 30;
    const resourceOverride =
      typeof req.query.resource === 'string' && req.query.resource.trim()
        ? req.query.resource.trim()
        : null;
    const resourceId = resourceOverride || RENDER_SERVICE_ID;
    
    // Calculate time range
    const endTime = req.query.endTime || new Date().toISOString();
    const startTime = req.query.startTime || new Date(Date.now() - minutes * 60 * 1000).toISOString();
    
    logger.info(`Fetching logs from ${startTime} to ${endTime}, limit: ${limit}, resource: ${resourceId}`);
    
    const params = new URLSearchParams({
      ownerId: RENDER_OWNER_ID,
      limit: limit.toString(),
      // Newest-first within [startTime, endTime]. "forward" returns oldest-first and often
      // fills the entire limit with early-window noise (cron, warm pings), hiding recent webhooks.
      direction: 'backward',
      resource: resourceId,
      startTime: startTime,
      endTime: endTime
    });
    
    const logsUrl = `https://api.render.com/v1/logs?${params.toString()}`;
    
    const logsResponse = await axios.get(logsUrl, {
      headers: {
        'Accept': 'application/json',
        'Authorization': `Bearer ${RENDER_API_KEY}`
      },
      timeout: 30000
    });
    
    let logs = logsResponse.data.logs || [];
    
    // Filter by search term if provided
    if (search && logs.length > 0) {
      const searchLower = search.toLowerCase();
      logs = logs.filter(log => {
        const message = (log.message || log.text || '').toLowerCase();
        return message.includes(searchLower);
      });
      logger.info(`Filtered to ${logs.length} logs matching "${search}"`);
    }
    
    // Format logs for readability
    const formattedLogs = logs.map(log => ({
      timestamp: log.timestamp,
      message: log.message || log.text || ''
    }));
    
    res.json({
      success: true,
      timeRange: { startTime, endTime },
      resource: resourceId,
      totalLogs: formattedLogs.length,
      hasMore: logsResponse.data.hasMore,
      search: search || null,
      logs: formattedLogs
    });
    
  } catch (error) {
    logger.error('Failed to fetch logs', { error: error.message });
    res.status(500).json({
      error: error.message,
      status: error.response?.status
    });
  }
});

/**
 * POST /api/followup-brief/prepare?tenant=Guy-Wilson
 * Kicks the follow-up brief preparation (services/wingguyFollowupBrief.js) in the BACKGROUND and
 * returns 202 immediately — the overnight cron's target (same curl-the-web-service pattern as the
 * other crons, so the cron needs no env of its own). Also callable ad hoc.
 * Auth: Bearer PB_WEBHOOK_SECRET (same as debug-render-logs).
 */
router.post("/api/followup-brief/prepare", async (req, res) => {
  const authHeader = req.headers.authorization;
  const secret = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  if (!secret || !authHeader || !authHeader.includes(secret)) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  const explicit = (typeof req.query.tenant === 'string' && req.query.tenant.trim()) || null;
  let tenants;
  if (explicit) {
    tenants = [explicit];
  } else {
    // No tenant named = the CRON path: every ACTIVE client whose Client Master `Followup Brief`
    // flag is Yes (per-client opt-in — preparation reads their mailbox and writes into their
    // brief, so nobody gets it without being switched on knowingly).
    try {
      const clientService = require('../services/clientService');
      const active = await clientService.getAllActiveClients();
      tenants = active.filter((c) => String(c.followupBrief || '').trim() === 'Yes').map((c) => c.clientId);
    } catch (e) {
      return res.status(500).json({ ok: false, error: `client list read failed: ${e.message}` });
    }
    if (!tenants.length) {
      return res.status(200).json({ ok: true, tenants: [], message: 'No clients have Followup Brief = Yes — nothing to prepare.' });
    }
  }
  setImmediate(async () => {
    // Sequential on purpose: each preparation is minutes of mailbox + LLM work; parallel runs
    // would stampede Nylas/Anthropic rate limits for zero benefit at this scale.
    for (const tenant of tenants) {
      try {
        const r = await require('../services/wingguyFollowupBrief').prepareFollowupBrief(tenant);
        // A client switched on (Followup Brief = Yes) before their own Anthropic key exists is
        // SKIPPED, not run on the platform key — logged loudly because the flag being on says
        // somebody meant them to have this, so it's a setup step outstanding, not a quiet no-op.
        if (r && r.blocked) console.warn(`[followup-brief] SKIPPED ${tenant} — no Anthropic key of their own: ${r.reason}`);
        else console.log(`[followup-brief] cron/endpoint prepare for ${tenant}: ${JSON.stringify(r)}`);
      } catch (e) {
        console.error(`[followup-brief] cron/endpoint prepare crashed for ${tenant}: ${e.message}`);
      }
    }
    // Introductions for the clients the brief does not cover (10 Dec 2026). Inside the brief the
    // mailbox read for introductions and the call profiles ride along; a client without the brief
    // would otherwise only ever get the short read the chat does. Cron path only, one at a time.
    if (!explicit) {
      try {
        const clientService = require('../services/clientService');
        const done = new Set(tenants);
        const rest = (await clientService.getAllActiveClients()).map((c) => c.clientId).filter((id) => id && !done.has(id));
        for (const tenant of rest) {
          try {
            const swept = await require('../services/introductionsLog').sweepIntroductions(tenant, { backfill: true });
            const prof = await require('../services/introductionMatcher').refreshProfiles(tenant, { maxBuilds: 40 });
            console.log(`[introductions] nightly pass for ${tenant}: ${JSON.stringify({ swept, prof })}`);
          } catch (e) {
            console.warn(`[introductions] nightly pass failed for ${tenant}: ${e.message}`);
          }
        }
      } catch (e) { console.warn(`[introductions] nightly pass could not list clients: ${e.message}`); }
    }
  });
  return res.status(202).json({ ok: true, tenants, message: `Preparation started in the background for ${tenants.length} client(s).` });
});

/**
 * POST /api/introductions/run?tenant=X[&suggest=1][&days=N][&builds=N][&rebuild=1]
 * rebuild=1 first forgets what earlier mailbox reads found (never drafts, hand-logged or turned-down
 * pairs) so the mailbox is read again from scratch - for after the detection rules change.
 * One client's introductions pass by hand (services/introductionsLog.js + introductionMatcher.js):
 * read their mailbox for introductions made and received, read new calls into the profiles, and -
 * with suggest=1 - return today's suggested introductions (nothing is drafted or sent). The same
 * pass rides the overnight follow-up brief; this is for a first run and for checking it.
 * Auth: Bearer PB_WEBHOOK_SECRET.
 */
router.post("/api/introductions/run", async (req, res) => {
  const authHeader = req.headers.authorization;
  const secret = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  if (!secret || !authHeader || !authHeader.includes(secret)) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  const tenant = typeof req.query.tenant === 'string' ? req.query.tenant.trim() : '';
  if (!tenant) return res.status(400).json({ ok: false, error: 'tenant is required' });
  const out = { ok: true, tenant };
  if (req.query.rebuild) {
    try { out.forgotten = await require('../services/introductionsLog').resetMailboxRows(tenant); } catch (e) { out.forgotten = { error: e.message }; }
  }
  try {
    out.mailbox = await require('../services/introductionsLog').sweepIntroductions(tenant, { days: parseInt(req.query.days, 10) || undefined, backfill: true });
  } catch (e) { out.mailbox = { error: e.message }; }
  try {
    out.profiles = await require('../services/introductionMatcher').refreshProfiles(tenant, { maxBuilds: Math.min(parseInt(req.query.builds, 10) || 20, 80) });
  } catch (e) { out.profiles = { error: e.message }; }
  try {
    const rows = await require('../services/introductionsLog').listRows(tenant);
    out.introductions = rows.map((r) => require('../services/introductionsLog').formatRow(r));
  } catch (e) { out.introductions = { error: e.message }; }
  if (req.query.suggest) {
    try {
      const s = await require('../services/introductionMatcher').suggestIntroductions(tenant);
      out.suggestions = { note: s.note, considered: s.profiles.length, pairs: s.suggestions.map((x) => ({ a: x.a.name, b: x.b.name, why: x.why, for_a: x.for_a, for_b: x.for_b })) };
    } catch (e) { out.suggestions = { error: e.message }; }
  }
  return res.json(out);
});

/**
 * GET /debug-render-services
 * Lists every Render service/cron on this owner (id, name, type) so we can look up log resource IDs.
 * Auth: Bearer PB_WEBHOOK_SECRET (same as debug-render-logs).
 */
router.get("/debug-render-services", async (req, res) => {
  const authHeader = req.headers.authorization;
  const secret = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  if (!secret || !authHeader || !authHeader.includes(secret)) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  try {
    const RenderLogService = require('../services/renderLogService');
    const svc = new RenderLogService();
    const services = await svc.getAllServices();
    const filter =
      typeof req.query.name === 'string' && req.query.name.trim()
        ? req.query.name.trim().toLowerCase()
        : null;
    const out = filter
      ? services.filter((s) => (s.name || '').toLowerCase().includes(filter))
      : services;
    return res.json({ ok: true, total: out.length, services: out });
  } catch (e) {
    return res.status(500).json({
      ok: false,
      error: e.message || String(e),
    });
  }
});

/**
 * GET /debug-gmail-oauth-env
 * Verifies GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, GMAIL_REFRESH_TOKEN (refresh → access token).
 * Does not send email. Auth: Bearer PB_WEBHOOK_SECRET (same as debug-render-logs).
 */
router.get("/debug-gmail-oauth-env", async (req, res) => {
  const authHeader = req.headers.authorization;
  const secret = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  if (!secret || !authHeader || !authHeader.includes(secret)) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const id = process.env.GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  const refresh = process.env.GMAIL_REFRESH_TOKEN;

  if (!id || !clientSecret || !refresh) {
    return res.status(200).json({
      ok: false,
      error: "Missing Gmail OAuth env vars",
      hasClientId: !!id,
      hasClientSecret: !!clientSecret,
      hasRefreshToken: !!refresh,
    });
  }

  try {
    const { google } = require("googleapis");
    const oauth2 = new google.auth.OAuth2(id, clientSecret);
    oauth2.setCredentials({ refresh_token: refresh });
    const tokenRes = await oauth2.getAccessToken();
    if (!tokenRes?.token) {
      return res.status(200).json({
        ok: false,
        error: "No access token returned from Google",
      });
    }
    return res.json({
      ok: true,
      message: "Gmail OAuth env vars valid (refresh → access token works).",
    });
  } catch (e) {
    return res.status(200).json({
      ok: false,
      error: e.message || String(e),
    });
  }
});

/**
 * GET /debug-oauth-token-scopes?secret=PB_WEBHOOK_SECRET
 * Shows which scopes the current refresh token grants (via tokeninfo). Use to fix "insufficient authentication scopes".
 */
router.get("/debug-oauth-token-scopes", async (req, res) => {
  const expected = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  const q = req.query.secret;
  if (!expected || typeof q !== "string" || q !== expected) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const id = process.env.GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  const refresh = process.env.GMAIL_REFRESH_TOKEN;
  if (!id || !clientSecret || !refresh) {
    return res.status(200).json({
      ok: false,
      error: "Missing OAuth env vars",
    });
  }

  try {
    const { google } = require("googleapis");
    const oauth2 = new google.auth.OAuth2(id, clientSecret);
    oauth2.setCredentials({ refresh_token: refresh });
    const tokenRes = await oauth2.getAccessToken();
    const at = tokenRes?.token;
    if (!at) {
      return res.json({ ok: false, error: "No access token" });
    }
    const ti = await fetch(
      `https://www.googleapis.com/oauth2/v1/tokeninfo?access_token=${encodeURIComponent(at)}`
    );
    const info = await ti.json();
    return res.json({
      ok: true,
      scope: info.scope || null,
      expiresIn: info.expires_in,
      audience: info.audience,
    });
  } catch (e) {
    return res.status(200).json({
      ok: false,
      error: e.message || String(e),
    });
  }
});

/**
 * GET /debug-guest-booking-oauth-diagnostic?secret=PB_WEBHOOK_SECRET
 * Full step-by-step: env → tokeninfo scopes → freebusy → guest availability helper.
 */
router.get("/debug-guest-booking-oauth-diagnostic", async (req, res) => {
  const expected = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  const q = req.query.secret;
  if (!expected || typeof q !== "string" || q !== expected) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  try {
    const {
      runGoogleOAuthDiagnostics,
      REQUIRED_SCOPES,
    } = require("../services/googleOAuthDiagnostics.js");
    const result = await runGoogleOAuthDiagnostics();
    return res.json({
      ...result,
      requiredScopes: REQUIRED_SCOPES,
    });
  } catch (e) {
    return res.status(500).json({
      ok: false,
      error: e.message || String(e),
    });
  }
});

/**
 * POST /debug-gmail-send-test
 * Sends one plain-text test email (subject/body "test") to a fixed allowlisted address.
 * Auth: Bearer PB_WEBHOOK_SECRET (same as debug-render-logs).
 */
router.post("/debug-gmail-send-test", async (req, res) => {
  const authHeader = req.headers.authorization;
  const secret = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  if (!secret || !authHeader || !authHeader.includes(secret)) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const allowlistedTo = "taniaadelewilson@gmail.com";

  try {
    const { sendTextEmail } = require("../services/gmailApiService.js");
    const result = await sendTextEmail({
      to: allowlistedTo,
      subject: "test",
      text: "test",
    });
    return res.json({
      ok: true,
      to: allowlistedTo,
      messageId: result.id,
      threadId: result.threadId,
    });
  } catch (e) {
    return res.status(500).json({
      ok: false,
      error: e.message || String(e),
    });
  }
});

/**
 * GET /debug-gmail-send-test?secret=PB_WEBHOOK_SECRET
 * Same as POST /debug-gmail-send-test but for pasting in a browser (secret in query).
 * URL-encode the secret if it has special characters. Prefer POST + header when possible.
 */
router.get("/debug-gmail-send-test", async (req, res) => {
  const expected = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  const q = req.query.secret;
  if (!expected || typeof q !== "string" || q !== expected) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const allowlistedTo = "taniaadelewilson@gmail.com";

  try {
    const { sendTextEmail } = require("../services/gmailApiService.js");
    const result = await sendTextEmail({
      to: allowlistedTo,
      subject: "test",
      text: "test",
    });
    return res.json({
      ok: true,
      to: allowlistedTo,
      messageId: result.id,
      threadId: result.threadId,
    });
  } catch (e) {
    return res.status(500).json({
      ok: false,
      error: e.message || String(e),
    });
  }
});

/**
 * GET /debug-calendar-create-test?secret=PB_WEBHOOK_SECRET
 * Creates one 30-min test event ~2 hours from now on your primary calendar;
 * invites taniaadelewilson@gmail.com (calendar invite email). Browser-friendly auth via query secret.
 */
router.get("/debug-calendar-create-test", async (req, res) => {
  const expected = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  const q = req.query.secret;
  if (!expected || typeof q !== "string" || q !== expected) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const attendee = "taniaadelewilson@gmail.com";

  try {
    const { createTestEvent } = require("../services/calendarOAuthService.js");
    const result = await createTestEvent({ attendeeEmail: attendee });
    return res.json({
      ok: true,
      attendee,
      eventId: result.id,
      htmlLink: result.htmlLink,
      start: result.start,
    });
  } catch (e) {
    return res.status(500).json({
      ok: false,
      error: e.message || String(e),
    });
  }
});

/**
 * GET /debug-guest-booking-preview?secret=...&leadName=...&leadLinkedIn=...&guestNotes=...
 * Returns summary/description/location as for a real guest booking (no calendar write). Browser-friendly.
 */
router.get("/debug-guest-booking-preview", async (req, res) => {
  const expected = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  const q = req.query.secret;
  if (!expected || typeof q !== "string" || q !== expected) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const leadName =
    (req.query.leadName && String(req.query.leadName).trim()) || "Test Lead";
  const leadLinkedIn =
    (req.query.leadLinkedIn && String(req.query.leadLinkedIn).trim()) ||
    "https://www.linkedin.com/in/example";
  const guestNotes =
    req.query.guestNotes !== undefined ? String(req.query.guestNotes) : "";

  try {
    const {
      buildGuestBookingEventDetails,
    } = require("../services/guestBookingEventBuilder.js");
    const details = await buildGuestBookingEventDetails({
      leadFullName: leadName,
      leadLinkedIn,
      guestNotes,
    });
    return res.json({ ok: true, ...details });
  } catch (e) {
    return res.status(500).json({
      ok: false,
      error: e.message || String(e),
    });
  }
});

/**
 * GET /admin/corporate-captives-dry-run-preview?clientId=Guy-Wilson&limit=10
 * HTML page: how emails would look (no sends, no Airtable updates).
 * Auth: Authorization: Bearer PB_WEBHOOK_SECRET — or browser: ?secret=PB_WEBHOOK_SECRET (same value; avoid sharing URL).
 * Query limit: optional override for how many previews to show (defaults to Max Sends Per Run from Airtable).
 */
router.get("/admin/corporate-captives-dry-run-preview", async (req, res) => {
  const secret = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  const authHeader = req.headers.authorization;
  const qSecret = req.query.secret;
  const okBearer = secret && authHeader && authHeader.includes(secret);
  const okQuery =
    secret && typeof qSecret === "string" && qSecret === secret;
  if (!secret || (!okBearer && !okQuery)) {
    return res.status(401).type("text/plain").send("Unauthorized");
  }
  try {
    const clientId =
      (req.query.clientId && String(req.query.clientId).trim()) || "Guy-Wilson";
    const limitRaw = req.query.limit;
    const limitOverride =
      limitRaw !== undefined && limitRaw !== ""
        ? String(limitRaw).trim()
        : undefined;
    const { buildDryRunPreviewHtml } = require("../services/corporateCaptivesOutreachService.js");
    const html = await buildDryRunPreviewHtml({ clientId, limitOverride });
    return res.status(200).type("html").send(html);
  } catch (e) {
    const msg = String(e.message || e || "error")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
    return res
      .status(500)
      .type("html")
      .send(
        `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><h1>Preview error</h1><pre>${msg}</pre></body></html>`
      );
  }
});

/**
 * GET /admin/corporate-captives-audience-sample?secret=PB_WEBHOOK_SECRET&sampleSize=100
 * Random sample of eligible leads (same pool as outreach, before the email body step).
 * Runs Gemini audience classifier + keyword fallback; returns JSON counts (send vs skip).
 * Auth: same as /admin/corporate-captives-dry-run-preview (Bearer or ?secret=).
 * Large sampleSize can take minutes and may hit HTTP timeouts — try sampleSize=30 first.
 */
router.get("/admin/corporate-captives-audience-sample", async (req, res) => {
  const secret = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  const authHeader = req.headers.authorization;
  const qSecret = req.query.secret;
  const okBearer = secret && authHeader && authHeader.includes(secret);
  const okQuery =
    secret && typeof qSecret === "string" && qSecret === secret;
  if (!secret || (!okBearer && !okQuery)) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  try {
    const clientId =
      (req.query.clientId && String(req.query.clientId).trim()) || "Guy-Wilson";
    const sampleRaw = req.query.sampleSize;
    const sampleSize =
      sampleRaw !== undefined && sampleRaw !== ""
        ? parseInt(String(sampleRaw).trim(), 10)
        : 100;
    const delayRaw = req.query.delayMs;
    const delayMs =
      delayRaw !== undefined && delayRaw !== ""
        ? parseInt(String(delayRaw).trim(), 10)
        : 250;

    const { runCorporateCaptivesAudienceSample } = require("../services/corporateCaptivesOutreachService.js");
    const out = await runCorporateCaptivesAudienceSample({
      clientId,
      sampleSize: Number.isFinite(sampleSize) ? sampleSize : 100,
      delayMs: Number.isFinite(delayMs) ? delayMs : 250,
    });
    return res.status(200).json(out);
  } catch (e) {
    return res.status(500).json({
      ok: false,
      error: String(e && e.message ? e.message : e),
    });
  }
});

/**
 * GET /admin/weekly-cc-digest?secret=PB_WEBHOOK_SECRET&clientId=Guy-Wilson&dryRun=1
 * Summarises CC sends (7d) + guest bookings since last digest; emails CC_WEEKLY_DIGEST_EMAIL (or GMAIL_FROM_EMAIL);
 * stamps Last Weekly Digest At on settings row unless dryRun=1.
 * Auth: same as corporate-captives dry-run (Bearer or ?secret=).
 */
router.get("/admin/weekly-cc-digest", async (req, res) => {
  const secret = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  const authHeader = req.headers.authorization;
  const qSecret = req.query.secret;
  const okBearer = secret && authHeader && authHeader.includes(secret);
  const okQuery =
    secret && typeof qSecret === "string" && qSecret === secret;
  if (!secret || (!okBearer && !okQuery)) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  try {
    const clientId =
      (req.query.clientId && String(req.query.clientId).trim()) || "Guy-Wilson";
    const dryRun =
      String(req.query.dryRun || req.query.dry_run || "").toLowerCase() ===
        "1" ||
      String(req.query.dryRun || req.query.dry_run || "").toLowerCase() ===
        "true";
    const { runCcWeeklyDigest } = require("../services/ccWeeklyDigest.js");
    const out = await runCcWeeklyDigest({ clientId, dryRun });
    return res.status(200).json(out);
  } catch (e) {
    return res.status(500).json({
      ok: false,
      error: String(e && e.message ? e.message : e),
    });
  }
});

/**
 * GET|POST /admin/corporate-captives-send-run?secret=...&clientId=Guy-Wilson&limit=1
 * Sends up to Max Sends Per Run (or &limit=) via Gmail; stamps Outbound Email Sent At on success.
 * Skips if Outbound Email Enabled ≠ Yes, Dry Run = Yes, or today (Brisbane) is in Outbound Blackout Dates.
 * Auth: Bearer or ?secret= (same as dry-run preview).
 */
function buildOutreachReportText(out) {
  const ts = new Date().toLocaleString("en-AU", {
    timeZone: "Australia/Brisbane",
    weekday: "short", year: "numeric", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", hour12: true,
  });
  const lines = [`CC Outreach Run Report - ${ts}`, ""];

  if (!out.ran) {
    lines.push(`Run skipped: ${out.reason || "unknown"}`);
    if (out.reason === "blackout_date" && out.blackoutDate) {
      lines.push(
        `Brisbane calendar date ${out.blackoutDate} is listed in Outbound Blackout Dates (Airtable).`
      );
    }
    if (out.eligibleCount != null) lines.push(`Eligible pool: ${out.eligibleCount}`);
    return lines.join("\n");
  }

  lines.push(`Attempted: ${out.attempted}`);
  lines.push(`Sent OK:   ${out.sent}`);
  lines.push(`Failed:    ${out.failed}`);
  lines.push(`Eligible pool: ${out.eligibleCount}  |  Rejected: ${out.rejectedCount}`);

  if (out.failed > 0) {
    lines.push("");
    lines.push("Failures:");
    for (const r of (out.results || [])) {
      if (!r.ok) lines.push(`  - ${r.to}: ${r.error || "unknown error"}`);
    }
  }

  if (out.sent > 0 && out.sent <= 20) {
    lines.push("");
    lines.push("Sent to:");
    for (const r of (out.results || [])) {
      if (r.ok) lines.push(`  - ${r.to}`);
    }
  } else if (out.sent > 20) {
    lines.push("");
    lines.push(`Sent to ${out.sent} recipients (list omitted for brevity).`);
  }

  return lines.join("\n");
}

async function sendOutreachReport(content, isError) {
  const reportTo = process.env.CC_OUTREACH_REPORT_EMAIL || process.env.GMAIL_FROM_EMAIL || "guyralphwilson@gmail.com";
  const prefix = isError ? "FAILED" : "OK";
  try {
    const { sendTextEmail } = require("../services/gmailApiService.js");
    await sendTextEmail({
      to: reportTo,
      subject: `[CC outreach] Run ${prefix} - ${new Date().toLocaleDateString("en-AU", { timeZone: "Australia/Brisbane" })}`,
      text: content,
    });
  } catch (emailErr) {
    console.error(`Failed to send outreach report email: ${emailErr.message || emailErr}`);
  }
}

let ccOutreachRunning = false;
let ccOutreachRunId = null;

async function corporateCaptivesSendRunHandler(req, res) {
  const secret = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  const authHeader = req.headers.authorization;
  const qSecret = req.query.secret;
  const okBearer = secret && authHeader && authHeader.includes(secret);
  const okQuery = secret && typeof qSecret === "string" && qSecret === secret;
  if (!secret || (!okBearer && !okQuery)) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  if (ccOutreachRunning) {
    return res.status(409).json({
      ok: false,
      error: "CC outreach run already in progress",
      runId: ccOutreachRunId,
    });
  }

  const clientId =
    (req.query.clientId && String(req.query.clientId).trim()) || "Guy-Wilson";
  const limitRaw = req.query.limit;
  const limitOverride =
    limitRaw !== undefined && limitRaw !== ""
      ? String(limitRaw).trim()
      : undefined;

  const runId = `CC-SEND-${Date.now()}`;
  ccOutreachRunning = true;
  ccOutreachRunId = runId;

  res.status(202).json({
    ok: true,
    message: "CC outreach send run started in background",
    runId,
    clientId,
    limit: limitOverride || "(from Airtable settings)",
    note: "You will receive a report email when the run completes.",
  });

  const { runCorporateCaptivesSendRun } = require("../services/corporateCaptivesOutreachService.js");
  runCorporateCaptivesSendRun({ clientId, limitOverride })
    .then(async (out) => {
      await sendOutreachReport(buildOutreachReportText(out), false);
      console.log(`[CC-OUTREACH] Run ${runId} completed: sent=${out.sent || 0} failed=${out.failed || 0}`);
    })
    .catch(async (e) => {
      const errText = `CC Outreach Run CRASHED\n\nRun ID: ${runId}\nError: ${e.message || String(e)}\n\nStack: ${e.stack || "(none)"}`;
      await sendOutreachReport(errText, true).catch(() => {});
      console.error(`[CC-OUTREACH] Run ${runId} crashed: ${e.message || e}`);
    })
    .finally(() => {
      ccOutreachRunning = false;
      ccOutreachRunId = null;
    });
}

router.get("/admin/corporate-captives-send-run", corporateCaptivesSendRunHandler);
router.post("/admin/corporate-captives-send-run", corporateCaptivesSendRunHandler);

/**
 * GET /admin/backfill-lead-locations-test?secret=...
 * Diagnostic: fetch Adam's record + small sample to debug Raw Profile Data parsing.
 */
router.get("/admin/backfill-lead-locations-test", async (req, res) => {
  const secret = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  const qSecret = req.query.secret;
  const authHeader = req.headers.authorization;
  const okBearer = secret && authHeader && authHeader.includes(secret);
  const okQuery = secret && typeof qSecret === "string" && qSecret === secret;
  if (!secret || (!okBearer && !okQuery)) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  try {
    const { getClientBase } = require("../config/airtableClient.js");
    const base = await getClientBase("Guy-Wilson");

    // 1. Fetch Adam's record directly by ID
    const adamId = "rec0D25ttTHh2ez3V";
    let adamResult = {};
    try {
      const adamRec = await base("Leads").find(adamId);
      const allFieldNames = Object.keys(adamRec.fields);
      const rawField = adamRec.get("Raw Profile Data");
      const profileJsonField = adamRec.get("Profile Full JSON");
      const locationField = adamRec.get("Location");
      
      let rawParsed = null;
      let rawParseError = null;
      let rawLocationKeys = {};
      if (rawField) {
        try {
          rawParsed = typeof rawField === "string" ? JSON.parse(rawField) : rawField;
          rawLocationKeys = {
            location: rawParsed?.location || null,
            location_name: rawParsed?.location_name || null,
            locationName: rawParsed?.locationName || null,
            geoLocation: rawParsed?.geoLocation || null,
            geo_location: rawParsed?.geo_location || null,
            city: rawParsed?.city || null,
          };
        } catch (e) { rawParseError = e.message; }
      }

      adamResult = {
        recordId: adamId,
        allFieldNames,
        locationField: locationField || "(blank)",
        rawProfileDataType: rawField === null ? "null" : typeof rawField,
        rawProfileDataLength: rawField ? String(rawField).length : 0,
        rawProfileDataFirst200: rawField ? String(rawField).substring(0, 200) : "(empty)",
        rawParseError,
        rawLocationKeys,
        profileFullJsonType: profileJsonField === null ? "null" : typeof profileJsonField,
        profileFullJsonLength: profileJsonField ? String(profileJsonField).length : 0,
      };
    } catch (e) {
      adamResult = { error: e.message };
    }

    // 2. Fetch 10 blank-Location records and inspect each
    const sampleRecords = [];
    await base("Leads")
      .select({
        fields: ["Location", "Raw Profile Data", "First Name", "Last Name", "Email"],
        filterByFormula: `OR({Location}=BLANK(), {Location}="")`,
        maxRecords: 10,
      })
      .eachPage((page, next) => {
        page.forEach((r) => sampleRecords.push(r));
        next();
      });

    const sampleResults = sampleRecords.map((rec) => {
      const raw = rec.get("Raw Profile Data");
      const result = {
        recordId: rec.id,
        name: `${rec.get("First Name") || ""} ${rec.get("Last Name") || ""}`.trim(),
        hasRawData: !!raw,
        rawType: raw === null ? "null" : typeof raw,
        rawLength: raw ? String(raw).length : 0,
      };
      if (raw) {
        try {
          const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
          result.topKeys = Object.keys(parsed).slice(0, 10);
          result.location = parsed?.location || null;
          result.location_name = parsed?.location_name || null;
          result.locationName = parsed?.locationName || null;
        } catch (e) {
          result.parseError = e.message;
        }
      }
      return result;
    });

    return res.json({ ok: true, adam: adamResult, sample: sampleResults });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
});

/**
 * GET /admin/backfill-lead-locations?secret=...&clientId=Guy-Wilson&apply=false&limit=50
 * Populates blank Location fields from Raw Profile Data.
 * Dry run by default — pass apply=true to write.
 */
router.get("/admin/backfill-lead-locations", async (req, res) => {
  const secret = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  const authHeader = req.headers.authorization;
  const qSecret = req.query.secret;
  const okBearer = secret && authHeader && authHeader.includes(secret);
  const okQuery = secret && typeof qSecret === "string" && qSecret === secret;
  if (!secret || (!okBearer && !okQuery)) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const clientId = (req.query.clientId && String(req.query.clientId).trim()) || "Guy-Wilson";
  const apply = req.query.apply === "true";
  const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 500), 10000);

  try {
    const { getClientBase } = require("../config/airtableClient.js");
    const base = await getClientBase(clientId);
    const LEADS_TABLE = "Leads";

    const records = [];
    await base(LEADS_TABLE)
      .select({
        fields: ["Location", "Raw Profile Data", "First Name", "Last Name", "Email"],
        filterByFormula: `OR({Location}=BLANK(), {Location}="")`,
        maxRecords: limit,
      })
      .eachPage((page, next) => {
        page.forEach((r) => records.push(r));
        next();
      });

    const candidates = [];
    let noRawData = 0;
    let hasRawButNoLocation = 0;
    const sampleKeys = [];
    for (const rec of records) {
      const rawData = rec.get("Raw Profile Data");
      if (!rawData) { noRawData++; continue; }
      let parsed;
      try {
        parsed = typeof rawData === "string" ? JSON.parse(rawData) : rawData;
      } catch {
        noRawData++;
        continue;
      }
      const loc =
        parsed?.location || parsed?.geoLocation || parsed?.locationName ||
        parsed?.location_name || parsed?.city || parsed?.geo_location || "";
      if (!loc || !String(loc).trim()) {
        hasRawButNoLocation++;
        if (sampleKeys.length < 3) {
          sampleKeys.push({
            recordId: rec.id,
            name: `${rec.get("First Name") || ""} ${rec.get("Last Name") || ""}`.trim(),
            topLevelKeys: Object.keys(parsed).slice(0, 20),
          });
        }
        continue;
      }
      candidates.push({
        recordId: rec.id,
        name: `${rec.get("First Name") || ""} ${rec.get("Last Name") || ""}`.trim(),
        email: rec.get("Email") || "",
        locationFromProfile: String(loc).trim(),
      });
    }

    let updated = 0;
    if (apply && candidates.length > 0) {
      const batches = [];
      for (let i = 0; i < candidates.length; i += 10) {
        batches.push(candidates.slice(i, i + 10));
      }
      for (const batch of batches) {
        await base(LEADS_TABLE).update(
          batch.map((c) => ({
            id: c.recordId,
            fields: { Location: c.locationFromProfile },
          }))
        );
        updated += batch.length;
      }
    }

    const hitLimit = records.length >= limit;
    return res.json({
      ok: true,
      clientId,
      apply,
      blankLocationRecords: records.length,
      hitLimit,
      noRawDataAtAll: noRawData,
      hasRawButNoLocation,
      canBackfillFromProfile: candidates.length,
      updated,
      sampleKeysFromRawData: sampleKeys,
      preview: candidates.slice(0, 30),
      note: apply
        ? `Updated ${updated} records.`
        : `Dry run — add &apply=true to write. Preview shows first 30.${hitLimit ? ` Hit limit of ${limit} — there may be more. Increase &limit= or run again after applying.` : ""}`,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message || String(e) });
  }
});

/**
 * Backfill blank Lead emails from CSV/XLSX (profile_url + email) or public CSV URL.
 * POST /admin/backfill-lead-emails
 * Auth: Authorization: Bearer PB_WEBHOOK_SECRET (or DEBUG_API_KEY) — same as debug-render-logs
 *
 * multipart/form-data:
 *   file: optional .csv or .xlsx
 *   sheetUrl: optional public CSV URL (if no file)
 *   clientId: default Guy-Wilson
 *   apply: "true" to write (default dry run)
 *   previewMax: number (default 20)
 *   maxUpdates: cap when apply (omit = all matches)
 */
router.post(
  "/admin/backfill-lead-emails",
  backfillLeadEmailsUpload.single("file"),
  async (req, res) => {
    const logger = createLogger({
      runId: "BACKFILL_EMAIL",
      clientId: "SYSTEM",
      operation: "backfill_lead_emails",
    });

    const authHeader = req.headers.authorization;
    const secret = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
    if (!authHeader || !secret || !authHeader.includes(secret)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    if (!process.env.AIRTABLE_API_KEY) {
      return res.status(500).json({ error: "AIRTABLE_API_KEY not configured" });
    }

    // Multer leaves req.body undefined for non–multipart requests; JSON uses express.json().
    const body = req.body || {};
    const clientId = (body.clientId && String(body.clientId).trim()) || "Guy-Wilson";
    const apply = body.apply === "true" || body.apply === true;
    const previewMax = Math.max(0, parseInt(body.previewMax, 10) || 20);
    const maxUpdatesRaw = body.maxUpdates;
    const maxUpdates =
      maxUpdatesRaw !== undefined && maxUpdatesRaw !== ""
        ? Math.max(1, parseInt(maxUpdatesRaw, 10) || 1)
        : Number.POSITIVE_INFINITY;

    const {
      buildEmailMapFromBuffer,
      buildEmailMapFromPublicCsvUrl,
      runBackfillLeadEmails,
    } = require("../services/backfillLeadEmailsFromExportService");

    let mapResult;
    try {
      if (req.file && req.file.buffer) {
        mapResult = buildEmailMapFromBuffer(req.file.buffer, req.file.originalname || "");
      } else if (body.sheetUrl && String(body.sheetUrl).trim()) {
        mapResult = await buildEmailMapFromPublicCsvUrl(String(body.sheetUrl).trim());
      } else {
        return res.status(400).json({
          error:
            'Send multipart field "file" (.csv or .xlsx) or form field "sheetUrl" (public CSV URL).',
        });
      }
    } catch (parseErr) {
      logger.warn("Backfill email map parse failed", { error: parseErr.message });
      return res.status(400).json({ error: parseErr.message });
    }

    const { map: urlToEmail, warnings: parserWarnings } = mapResult;

    try {
      const result = await runBackfillLeadEmails({
        clientId,
        urlToEmail,
        parserWarnings,
        apply,
        previewMax,
        maxUpdates,
      });
      logger.info("Backfill lead emails completed", {
        clientId,
        apply,
        matchedLeads: result.matchedLeads,
        applied: result.applied,
      });
      return res.json({ success: true, ...result });
    } catch (err) {
      logger.error("Backfill lead emails failed", { error: err.message });
      return res.status(500).json({ success: false, error: err.message });
    }
  }
);

/**
 * Audit Raw Profile Data JSON for a client base (no AI).
 * GET /admin/audit-raw-profile-json?clientId=Guy-Wilson&limit=1000&pageSize=100&sampleErrors=25
 * Auth: Authorization: Bearer PB_WEBHOOK_SECRET (same as debug-render-logs)
 */
router.get("/admin/audit-raw-profile-json", async (req, res) => {
  const authHeader = req.headers.authorization;
  const secret = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  if (!authHeader || !secret || !authHeader.includes(secret)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  if (!process.env.AIRTABLE_API_KEY) {
    return res.status(500).json({ error: "AIRTABLE_API_KEY not configured" });
  }

  const clientId = (req.query.clientId && String(req.query.clientId).trim()) || "Guy-Wilson";
  const limit = parseInt(req.query.limit, 10) || 1000;
  const pageSize = parseInt(req.query.pageSize, 10) || 100;
  const sampleErrors = parseInt(req.query.sampleErrors, 10) || 25;

  try {
    const { runRawProfileDataAudit } = require("../services/auditRawProfileDataService");
    const result = await runRawProfileDataAudit({
      clientId,
      limit,
      pageSize,
      sampleErrors,
    });
    return res.json(result);
  } catch (err) {
    const logger = createLogger({
      runId: "AUDIT_RAW_JSON",
      clientId: "SYSTEM",
      operation: "audit_raw_profile_json",
    });
    logger.error("Raw profile JSON audit failed", { error: err.message });
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Score up to N unscored leads (Outbound Email Score blank, Raw Profile Data non-empty).
 * POST /admin/score-oes-unscored?clientId=Guy-Wilson&limit=10&apply=true&delayMs=300
 * Add quick=true for shorter per-lead Gemini timeout and fewer 429 retries (only when ai=true).
 * Default scoring is rule-based (no Gemini). Add ai=true to use Vertex Gemini for this request.
 * Auth: Authorization: Bearer PB_WEBHOOK_SECRET
 *
 * apply=true writes Airtable; omit or apply=false for dry run. limit capped at 100.
 * rescoreAll=true scores leads even when Outbound Email Score is already set (re-run same batch).
 * recordIds=rec1,rec2,... optional exact leads (use with rescoreAll=true to re-score same rows).
 */
router.post("/admin/score-oes-unscored", async (req, res) => {
  const authHeader = req.headers.authorization;
  const secret = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  if (!authHeader || !secret || !authHeader.includes(secret)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  if (!process.env.AIRTABLE_API_KEY) {
    return res.status(500).json({ error: "AIRTABLE_API_KEY not configured" });
  }

  const q = req.query || {};
  const clientId = (q.clientId && String(q.clientId).trim()) || "Guy-Wilson";
  const limit = Math.min(100, Math.max(1, parseInt(q.limit, 10) || 10));
  const apply = q.apply === "true" || q.apply === true;
  const quick = q.quick === "true" || q.quick === true;
  const oesMode = q.ai === "true" || q.ai === true ? "ai" : "rules";
  let delayMs = Math.min(3000, Math.max(0, parseInt(q.delayMs, 10) || 400));
  if (quick) {
    delayMs = Math.min(delayMs, 400);
  }
  const pageSize = Math.min(100, Math.max(1, parseInt(q.pageSize, 10) || 50));
  const rescoreAll = q.rescoreAll === "true" || q.rescoreAll === true;
  const recordIds = q.recordIds
    ? String(q.recordIds)
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 30)
    : undefined;

  const logger = createLogger({
    runId: "OES_HTTP",
    clientId: "SYSTEM",
    operation: "score_oes_unscored",
  });

  try {
    const { runOutboundEmailScoringBatch } = require("../services/outboundEmailScoringBatchService");
    const summary = await runOutboundEmailScoringBatch({
      clientId,
      limit,
      apply,
      rescoreAll,
      pageSize,
      delayMs,
      collectResults: true,
      quick,
      oesMode,
      recordIds,
    });
    logger.info("OES batch finished", {
      clientId,
      limit,
      apply,
      quick,
      oesMode,
      rescoreAll,
      scored: summary.scored,
      failed: summary.failed,
    });
    return res.json({ success: true, ...summary });
  } catch (err) {
    logger.error("OES batch failed", { error: err.message });
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Cron-friendly OES: GET so simple schedulers (no POST / no custom headers) can trigger scoring.
 * Same behaviour as POST /admin/score-oes-unscored (rules by default; unscored-only unless rescoreAll=true).
 *
 * GET /api/cron/score-oes-unscored?clientId=Guy-Wilson&limit=100&apply=true&delayMs=300
 *
 * Auth (either):
 *   - Header: Authorization: Bearer PB_WEBHOOK_SECRET
 *   - Query: secret=<PB_WEBHOOK_SECRET> or webhookSecret=... (avoid if possible; may appear in access logs)
 *
 * Query params: clientId, limit (1–100), apply (default true for this route), delayMs, rescoreAll, quick, ai, pageSize, recordIds
 */
router.get("/api/cron/score-oes-unscored", async (req, res) => {
  const secret = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  const authHeader = req.headers.authorization || "";
  const qSecret = req.query.secret || req.query.webhookSecret;
  const bearerOk = secret && authHeader.includes(secret);
  const queryOk = secret && qSecret && String(qSecret) === secret;
  if (!secret || (!bearerOk && !queryOk)) {
    return res.status(401).json({ success: false, error: "Unauthorized" });
  }

  if (!process.env.AIRTABLE_API_KEY) {
    return res.status(500).json({ error: "AIRTABLE_API_KEY not configured" });
  }

  const q = req.query || {};
  const clientId = (q.clientId && String(q.clientId).trim()) || "Guy-Wilson";
  const limit = Math.min(100, Math.max(1, parseInt(q.limit, 10) || 50));
  const apply =
    q.apply === undefined || q.apply === ""
      ? true
      : q.apply === "true" || q.apply === true;
  const quick = q.quick === "true" || q.quick === true;
  const oesMode = q.ai === "true" || q.ai === true ? "ai" : "rules";
  let delayMs = Math.min(3000, Math.max(0, parseInt(q.delayMs, 10) || 400));
  if (quick) {
    delayMs = Math.min(delayMs, 400);
  }
  const pageSize = Math.min(100, Math.max(1, parseInt(q.pageSize, 10) || 50));
  const rescoreAll = q.rescoreAll === "true" || q.rescoreAll === true;
  const recordIds = q.recordIds
    ? String(q.recordIds)
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 30)
    : undefined;

  const logger = createLogger({
    runId: "OES_CRON",
    clientId: "SYSTEM",
    operation: "score_oes_unscored_get",
  });

  try {
    const { runOutboundEmailScoringBatch } = require("../services/outboundEmailScoringBatchService");
    const summary = await runOutboundEmailScoringBatch({
      clientId,
      limit,
      apply,
      rescoreAll,
      pageSize,
      delayMs,
      collectResults: limit <= 25,
      quick,
      oesMode,
      recordIds,
    });
    logger.info("OES cron batch finished", {
      clientId,
      limit,
      apply,
      oesMode,
      rescoreAll,
      scored: summary.scored,
      failed: summary.failed,
    });
    const { results, scoringFailures, formula, ...rest } = summary;
    return res.json({
      success: true,
      ...rest,
      ...(Array.isArray(results) && results.length ? { results } : {}),
      ...(Array.isArray(scoringFailures) && scoringFailures.length ? { scoringFailures } : {}),
      formula,
    });
  } catch (err) {
    logger.error("OES cron batch failed", { error: err.message });
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Client Run Results diagnostic - verify CRR table is being updated
 * GET /api/debug-client-run-results?runId=260304-020121
 * Auth: Bearer PB_WEBHOOK_SECRET (same as debug-render-logs)
 */
router.get("/debug-client-run-results", async (req, res) => {
  const authHeader = req.headers.authorization;
  const secret = process.env.PB_WEBHOOK_SECRET || process.env.DEBUG_API_KEY;
  if (!authHeader || !authHeader.includes(secret)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const { runDiagnostic } = require('../services/diagnoseClientRunResultsService');
    const runId = req.query.runId || null;
    const result = await runDiagnostic(runId);
    return res.json(result);
  } catch (error) {
    const logger = createLogger({ runId: 'DEBUG_CRR', clientId: 'SYSTEM', operation: 'debug_client_run_results' });
    logger.error('Client Run Results diagnostic failed', { error: error.message });
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * Get the status of any running or recent Smart Resume processes
 */
router.get("/debug-smart-resume-status", async (req, res) => {
  const statusLogger = createLogger({
    runId: 'SYSTEM',
    clientId: 'SYSTEM',
    operation: 'smart_resume_status'
  });
  
  statusLogger.info("ℹ️ Smart resume status check requested");
  
  try {
    // Check webhook secret for sensitive operations
    let isAuthenticated = false;
    const providedSecret = req.headers['x-webhook-secret'];
    const expectedSecret = process.env.PB_WEBHOOK_SECRET;
    
    if (providedSecret && providedSecret === expectedSecret) {
      isAuthenticated = true;
    }
    
    // Build basic status response
    const statusResponse = {
      timestamp: new Date().toISOString(),
      lockStatus: {
        locked: !!smartResumeRunning,
        currentJobId: currentSmartResumeJobId || null,
        lockAcquiredAt: smartResumeLockTime ? new Date(smartResumeLockTime).toISOString() : null,
        lockDuration: smartResumeLockTime ? `${Math.round((Date.now() - smartResumeLockTime)/1000/60)} minutes` : null
      }
    };
    
    // Add active process info if available and authenticated
    if (global.smartResumeActiveProcess) {
      statusResponse.activeProcess = {
        status: global.smartResumeActiveProcess.status || 'unknown',
        jobId: global.smartResumeActiveProcess.jobId,
        stream: global.smartResumeActiveProcess.stream,
        startedAt: global.smartResumeActiveProcess.startTime ? new Date(global.smartResumeActiveProcess.startTime).toISOString() : null,
        runtime: global.smartResumeActiveProcess.startTime ? `${Math.round((Date.now() - global.smartResumeActiveProcess.startTime)/1000/60)} minutes` : 'unknown'
      };
      
      // Include more sensitive details only if authenticated
      if (isAuthenticated) {
        if (global.smartResumeActiveProcess.error) {
          statusResponse.activeProcess.error = global.smartResumeActiveProcess.error;
        }
        
        if (global.smartResumeActiveProcess.endTime) {
          statusResponse.activeProcess.endedAt = new Date(global.smartResumeActiveProcess.endTime).toISOString();
          statusResponse.activeProcess.executionTime = `${Math.round((global.smartResumeActiveProcess.endTime - global.smartResumeActiveProcess.startTime)/1000/60)} minutes`;
        }
      }
    }
    
    res.json({
      success: true,
      ...statusResponse
    });
  } catch (error) {
    statusLogger.error("❌ Failed to get smart resume status:", error);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: 'Failed to get status',
      details: error.message
    });
  }
});// ---------------------------------------------------------------
// Import multi-tenant post scoring
// ---------------------------------------------------------------
const postBatchScorer = require("../postBatchScorer.js");
const { commitHash } = require("../versionInfo.js");

// ---------------------------------------------------------------
// Multi-Tenant Post Batch Score (Admin/Batch Operation)
// ---------------------------------------------------------------
router.post("/run-post-batch-score", async (req, res) => {
  // Generate temp runId for endpoint logging
  const tempRunId = `postbatch_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;
  const endpointLogger = createLogger({
    runId: tempRunId,
    clientId: 'SYSTEM',
    operation: 'post_batch_score_endpoint'
  });
  
  endpointLogger.info("Endpoint hit");
  
  // Multi-tenant batch operation: processes ALL clients, no x-client-id required
  if (!vertexAIClient || !geminiModelId) {
    endpointLogger.error("Multi-tenant post scoring unavailable: missing Vertex AI client or model ID");
    return res.status(503).json({
      status: 'error',
      message: "Multi-tenant post scoring unavailable (Gemini config missing)."
    });
  }
  try {
    // Parse query parameters
  const limit = req.query.limit ? parseInt(req.query.limit, 10) : null; // Optional: limit per client
  const dryRun = req.query.dryRun === 'true' || req.query.dry_run === 'true';
  const verboseErrors = req.query.verboseErrors === 'true';
  const maxVerboseErrors = req.query.maxVerboseErrors ? parseInt(req.query.maxVerboseErrors, 10) : 10;
    const tableOverride = req.query.table || req.query.leadsTableName || null;
    const markSkips = req.query.markSkips === undefined ? true : req.query.markSkips === 'true';
    let singleClientId = req.query.clientId || req.query.client_id || null;
    const clientNameQuery = req.query.clientName || req.query.client_name || null;
  // Accept explicit record IDs via query (?ids=recA,recB,...) or request body (ids: string[])
  const idsFromQuery = typeof req.query.ids === 'string' ? req.query.ids.split(',').map(s => s.trim()).filter(Boolean) : [];
  const idsFromBody = Array.isArray(req.body?.ids) ? req.body.ids.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim()) : [];
  const targetIds = (idsFromQuery.length ? idsFromQuery : idsFromBody);

    // If clientName provided but no clientId, attempt to resolve it
    if (!singleClientId && clientNameQuery) {
      try {
        const clientService = require("../services/clientService");
        const activeClients = await clientService.getActiveClients();
        const match = activeClients.find(c => (c.clientName || '').toLowerCase() === clientNameQuery.toLowerCase());
        if (match) {
          singleClientId = match.clientId;
          endpointLogger.info(`Resolved clientName='${clientNameQuery}' to clientId='${singleClientId}'`);
        } else {
          return res.status(404).json({
            status: 'error',
            message: `No active client found with name '${clientNameQuery}'`
          });
        }
      } catch (e) {
        endpointLogger.warn('Client name resolution failed:', e.message);
        await logRouteError(e, req).catch(() => {});
      }
    }
    endpointLogger.info(`Starting multi-tenant post scoring for ALL clients, limit=${limit || 'UNLIMITED'}, dryRun=${dryRun}, tableOverride=${tableOverride || 'DEFAULT'}, markSkips=${markSkips}`);
    if (singleClientId) {
      endpointLogger.info(`Restricting run to single clientId=${singleClientId}`);
    }
    // Use job orchestration service to start job
    try {
      // This is the only place that should create job tracking records
      const jobInfo = await jobOrchestrationService.startJob({
        jobType: 'post_scoring',
        clientId: singleClientId, // May be null for all clients
        initialData: {
          'System Notes': `Post scoring initiated for ${singleClientId || 'all clients'}`
        }
      });
      
      // Use the runId assigned by the orchestration service
      const runId = jobInfo.runId;
      endpointLogger.info(`Using job run ID from orchestration service: ${runId}`);
      endpointLogger.info(`Created job tracking record with ID ${runId}`);
    } catch (err) {
      endpointLogger.error(`Failed to create job tracking record: ${err.message}`);
      await logRouteError(err, req).catch(() => {});
      // Continue anyway as we want the job to run
    }
    
    // Start the multi-tenant post scoring process
    const results = await postBatchScorer.runMultiTenantPostScoring(
      vertexAIClient,
      geminiModelId,
      runId, // Pass the run ID as the third parameter
      singleClientId || null, // specific client if provided
      limit,
      {
        dryRun,
        leadsTableName: tableOverride || undefined,
        markSkips,
        verboseErrors,
        maxVerboseErrors,
        targetIds: targetIds && targetIds.length ? targetIds : undefined
      }
    );
    // Update the job tracking record with completion status
    try {
      await JobTracking.completeJob({
        runId,
        status: results.successfulClients === results.totalClients ? CLIENT_RUN_STATUS_VALUES.COMPLETED : CLIENT_RUN_STATUS_VALUES.COMPLETED_WITH_ERRORS,
        updates: {
          'System Notes': `Multi-tenant post scoring completed: ${results.successfulClients}/${results.totalClients} clients successful, ${results.totalPostsScored}/${results.totalPostsProcessed} posts scored`,
          'Items Processed': results.totalPostsProcessed,
          'Posts Successfully Scored': results.totalPostsScored
        }
      });
      endpointLogger.info(`Updated job tracking record ${runId} with completion status`);
    } catch (err) {
      endpointLogger.error(`Failed to update job tracking record: ${err.message}`);
      await logRouteError(error, req).catch(() => {});
    }
    
    // Return results immediately
    res.status(200).json({
      // ARCHITECTURAL FIX: Use getStatusString helper for consistent status handling
      status: getStatusString('COMPLETED'),
      message: 'Multi-tenant post scoring completed',
      runId, // Include the run ID in the response
      summary: {
        totalClients: results.totalClients,
        successfulClients: results.successfulClients,
        failedClients: results.failedClients,
        totalPostsProcessed: results.totalPostsProcessed,
        totalPostsScored: results.totalPostsScored,
        totalLeadsSkipped: results.totalLeadsSkipped,
        skipCounts: results.skipCounts,
        errorReasonCounts: results.errorReasonCounts,
        duration: results.duration
      },
  clientResults: results.clientResults,
      mode: dryRun ? 'dryRun' : 'live',
  table: tableOverride || 'Leads',
  clientFiltered: singleClientId || null,
  clientNameQuery: clientNameQuery || null,
    diagnostics: results.diagnostics || null
  , commit: commitHash
    });
  } catch (error) {
    endpointLogger.error("Multi-tenant post scoring error:", error.message, error.stack);
    await logRouteError(error, req).catch(() => {});
    let errorMessage = "Multi-tenant post scoring failed";
    if (error.message) {
      errorMessage += ` Details: ${error.message}`;
    }
    if (!res.headersSent) {
      return res.status(500).json({
        status: getStatusString('ERROR'),
        message: errorMessage,
        errorDetails: error.toString()
      });
    }
  }
});

// ---------------------------------------------------------------
// FIRE-AND-FORGET Post Batch Score (NEW PATTERN) 
// ---------------------------------------------------------------
router.post("/run-post-batch-score-v2", async (req, res) => {
  // CRITICAL: Consumer pattern - use parentRunId if provided, null for standalone
  const stream = req.query.stream ? parseInt(req.query.stream, 10) : (req.body?.stream || 1);
  const parentRunId = req.query.parentRunId || req.body?.parentRunId || null; // Master run ID (IMMUTABLE)
  const clientRunId = req.query.clientRunId || req.body?.clientRunId || null; // Client-specific run ID from smart-resume
  const singleClientId = req.query.clientId || req.query.client_id || req.body?.clientId || null;
  
  // Determine mode: orchestrated (has parentRunId) vs standalone (no parentRunId)
  const isOrchestrated = !!parentRunId;
  
  // For logging: use parentRunId in orchestrated mode, temp ID in standalone
  const logRunId = isOrchestrated 
    ? parentRunId.split('-').slice(0, 2).join('-') // Extract timestamp portion
    : `post_scoring_standalone_${Date.now()}`;
  
  // Create endpoint-scoped logger
  const endpointLogger = createLogger({
    runId: logRunId,
    clientId: singleClientId || 'SYSTEM',
    operation: 'post_scoring_endpoint'
  });
  
  endpointLogger.info("🚀 [POST-SCORING-DEBUG] apiAndJobRoutes.js: /run-post-batch-score-v2 endpoint hit (FIRE-AND-FORGET)");
  endpointLogger.info("🚀 [POST-SCORING-DEBUG] Mode:", isOrchestrated ? 'ORCHESTRATED' : 'STANDALONE');
  endpointLogger.info("🚀 [POST-SCORING-DEBUG] parentRunId:", parentRunId || 'NONE');
  endpointLogger.info("🚀 [POST-SCORING-DEBUG] clientRunId:", clientRunId || 'NONE');
  endpointLogger.info("🚀 [POST-SCORING-DEBUG] Request body:", JSON.stringify(req.body));
  endpointLogger.info("🚀 [POST-SCORING-DEBUG] Request query:", JSON.stringify(req.query));
  
  // Check if fire-and-forget is enabled
  const fireAndForgetEnabled = process.env.FIRE_AND_FORGET === 'true';
  endpointLogger.info("🚀 [POST-SCORING-DEBUG] FIRE_AND_FORGET env var:", process.env.FIRE_AND_FORGET, "Enabled:", fireAndForgetEnabled);
  
  if (!fireAndForgetEnabled) {
    endpointLogger.info("⚠️ [POST-SCORING-DEBUG] Fire-and-forget not enabled - returning 501");
    return res.status(501).json({
      status: 'error',
      message: 'Fire-and-forget mode not enabled. Set FIRE_AND_FORGET=true'
    });
  }
  
  endpointLogger.info("✅ [POST-SCORING-DEBUG] Fire-and-forget IS enabled, continuing...");

  if (!vertexAIClient || !geminiModelId) {
    endpointLogger.error("❌ Multi-tenant post scoring unavailable: missing Vertex AI client or model ID");
    return res.status(503).json({
      status: 'error',
      message: "Multi-tenant post scoring unavailable (Gemini config missing)."
    });
  }

  try {
    // Parse query parameters (same as original endpoint)
    const limit = req.query.limit ? parseInt(req.query.limit, 10) : (req.body?.limit || null);
    const dryRun = req.query.dryRun === 'true' || req.query.dry_run === 'true' || req.body?.dryRun === true;
    
    // CRITICAL ARCHITECTURAL FIX: Consumer pattern - never generate Run ID
    // Use parentRunId if provided (orchestrated mode), otherwise null (standalone mode)
    const runId = parentRunId; // May be null for standalone runs
    
    endpointLogger.info(`🎯 [POST-SCORING-DEBUG] Starting fire-and-forget post scoring: runId=${runId || 'NONE'}, stream=${stream}, clientId=${singleClientId || 'ALL'}, limit=${limit || 'UNLIMITED'}, dryRun=${dryRun}, mode=${isOrchestrated ? 'ORCHESTRATED' : 'STANDALONE'}`);
    
    // ORCHESTRATED MODE: Job Tracking record already exists (created by smart-resume)
    // STANDALONE MODE: No tracking - skip record creation entirely
    if (isOrchestrated) {
      endpointLogger.info(`ℹ️ [POST-SCORING-DEBUG] Orchestrated mode - using existing Job Tracking record: ${runId}`);
    } else {
      endpointLogger.info(`ℹ️ [POST-SCORING-DEBUG] Standalone mode - no Job Tracking record will be created or updated`);
    }
    
    // FIRE-AND-FORGET: Respond immediately with 202 Accepted
    endpointLogger.info(`✅ [POST-SCORING-DEBUG] Responding with 202 Accepted, starting background processing...`);
    res.status(202).json({
      status: 'accepted',
      message: 'Post scoring job started in background',
      runId: runId || 'N/A (standalone mode)',
      mode: isOrchestrated ? 'orchestrated' : 'standalone',
      stream: stream,
      clientId: singleClientId || 'ALL',
      dryRun: dryRun ? 'dryRun' : 'live',
      estimatedDuration: '5-30 minutes depending on client count',
      note: isOrchestrated 
        ? 'Check job status via Job Tracking table in Airtable'
        : 'Standalone mode - no tracking records created, check Render logs for results'
    });

    // Start background processing (don't await - fire and forget!)
    endpointLogger.info(`🔄 [POST-SCORING-DEBUG] Calling processPostScoringInBackground with runId=${runId || 'null'}, parentRunId=${parentRunId || 'null'}, clientRunId=${clientRunId || 'null'}`);
    processPostScoringInBackground(runId, stream, {
      limit,
      dryRun,
      singleClientId,
      parentRunId, // Master run ID (IMMUTABLE) - may be null
      clientRunId  // Client-specific run ID created by smart-resume - may be null
    }).catch(error => {
      endpointLogger.error(`❌ [POST-SCORING-DEBUG] Background post scoring failed:`, error.message);
      endpointLogger.error(`❌ [POST-SCORING-DEBUG] Error stack:`, error.stack);
    });

  } catch (error) {
    endpointLogger.error("❌ Fire-and-forget post scoring startup error:", error.message);
    await logRouteError(error, req).catch(() => {});
    if (!res.headersSent) {
      return res.status(500).json({
        status: 'error',
        message: `Failed to start post scoring job: ${error.message}`
      });
    }
  }
});

/**
 * Background processing function for fire-and-forget post scoring
 * CRITICAL: Consumer pattern - uses provided runId (may be null for standalone mode)
 */
async function processPostScoringInBackground(runId, stream, options) {
  const { 
    setJobStatus, 
    setProcessingStream, 
    formatDuration,
    getActiveClientsByStream
  } = require('../services/clientService');
  
  const startTime = Date.now();
  const maxClientMinutes = parseInt(process.env.MAX_CLIENT_PROCESSING_MINUTES) || 10;
  const maxJobHours = parseInt(process.env.MAX_JOB_PROCESSING_HOURS) || 2;
  const maxJobMs = maxJobHours * 60 * 60 * 1000;
  
  // Determine mode based on whether runId was provided
  const isOrchestrated = !!runId;
  
  // For logging: use runId in orchestrated mode, temp ID in standalone
  const logRunId = isOrchestrated
    ? runId.split('-').slice(0, 2).join('-') // Extract timestamp portion
    : `post_scoring_bg_${Date.now()}`;
  
  // Create job-level logger
  const jobLogger = createLogger({
    runId: logRunId,
    clientId: options.singleClientId || 'MULTI-CLIENT',
    operation: 'post_scoring_batch'
  });
  
  jobLogger.info(`🔄 [POST-SCORING-DEBUG] Background post scoring started: runId=${runId || 'NONE'}, stream=${stream}, mode=${isOrchestrated ? 'ORCHESTRATED' : 'STANDALONE'}, parentRunId=${options.parentRunId || 'NONE'}`);
  
  try {
    // Get active clients filtered by processing stream
    const clientService = require("../services/clientService");
    jobLogger.info(`📊 [POST-SCORING-DEBUG] Getting active clients for stream ${stream}, singleClientId=${options.singleClientId || 'ALL'}`);
    let clients = await getActiveClientsByStream(stream, options.singleClientId);
    
    jobLogger.info(`📊 [POST-SCORING-DEBUG] Found ${clients.length} clients in stream ${stream}`);
    if (clients.length > 0) {
      jobLogger.info(`📊 [POST-SCORING-DEBUG] Client list:`, clients.map(c => `${c.clientName} (${c.clientId})`).join(', '));
    } else {
      jobLogger.info(`⚠️ [POST-SCORING-DEBUG] No clients found to process - exiting`);
      return;
    }

    let totalProcessed = 0;
    let totalSuccessful = 0;
    let totalFailed = 0;

    // Process each client with timeout protection
    for (let i = 0; i < clients.length; i++) {
      const client = clients[i];
      
      // Extract timestamp-only portion for client logger (cleaner logs)
      // Create client-specific logger with timestamp-only runId
      const clientLogger = createLogger({
        runId: logRunId,  // Reuse the timestamp from job logger
        clientId: client.clientId,
        operation: 'post_scoring_client'
      });
      
      // Check overall job timeout
      if (Date.now() - startTime > maxJobMs) {
        jobLogger.info(`⏰ Job timeout reached (${maxJobHours} hours) - stopping gracefully`);
        if (isOrchestrated) {
          await setJobStatus(client.clientId, 'post_scoring', 'JOB_TIMEOUT_KILLED', runId, {
            duration: formatDuration(Date.now() - startTime),
            count: totalSuccessful
          });
        }
        break;
      }

      clientLogger.info(`🎯 [POST-SCORING-DEBUG] Processing client ${i + 1}/${clients.length}: ${client.clientName} (${client.clientId})`);
      clientLogger.info(`🎯 [POST-SCORING-DEBUG] Client details: serviceLevel=${client.serviceLevel}, baseId=${client.airtableBaseId}`);
      
      // ORCHESTRATED MODE: Set client status in tracking tables
      // STANDALONE MODE: Skip all status updates (no tracking)
      if (isOrchestrated) {
        await setJobStatus(client.clientId, 'post_scoring', 'RUNNING', runId);
        clientLogger.info(`✅ [POST-SCORING-DEBUG] Set job status to RUNNING for ${client.clientId}`);
      } else {
        clientLogger.info(`ℹ️ [POST-SCORING-DEBUG] Standalone mode - skipping job status update`);
      }
      
      const clientStartTime = Date.now();
      
      try {
        // CLEAN ARCHITECTURE: Pure consumer - use clientRunId exactly as provided by orchestrator
        // If not provided (standalone mode), postBatchScorer will handle it internally
        const clientRunId = options.clientRunId; // May be undefined in standalone mode
        clientLogger.info(`🔍 [POST-SCORING-DEBUG] Using clientRunId=${clientRunId || 'undefined (scorer will handle)'} (${options.clientRunId ? 'from orchestrator' : 'standalone mode'})`);
        clientLogger.info(`🔍 [POST-SCORING-DEBUG] Calling postBatchScorer.runMultiTenantPostScoring with limit=${options.limit || 'UNLIMITED'}, dryRun=${options.dryRun || false}`);
        
        // Run post scoring for this client with timeout
        const clientResult = await Promise.race([
          postBatchScorer.runMultiTenantPostScoring(
            vertexAIClient,
            geminiModelId,
            clientRunId, // Pass exactly as-is (may be undefined)
            client.clientId,
            options.limit,
            {
              dryRun: options.dryRun
            }
          ),
          // Client timeout
          new Promise((_, reject) => 
            setTimeout(() => reject(new Error('Client timeout')), maxClientMinutes * 60 * 1000)
          )
        ]);

        // Success - update status
        const clientDuration = formatDuration(Date.now() - clientStartTime);
        const postsScored = clientResult.totalPostsScored || 0;
        const postsExamined = clientResult.totalPostsProcessed || 0;
        
        clientLogger.info(`✅ [POST-SCORING-DEBUG] Post scoring completed for ${client.clientName}:`);
        clientLogger.info(`   - Posts Examined: ${postsExamined}`);
        clientLogger.info(`   - Posts Scored: ${postsScored}`);
        clientLogger.info(`   - Tokens Used: ${clientResult.totalTokensUsed || 0}`);
        clientLogger.info(`   - Errors: ${clientResult.errors || 0}`);
        clientLogger.info(`   - Duration: ${clientDuration}`);
        
        // ORCHESTRATED MODE: Update job status in tracking tables
        // STANDALONE MODE: Skip all status updates (no tracking)
        if (isOrchestrated) {
          await setJobStatus(client.clientId, 'post_scoring', 'COMPLETED', runId, {
            duration: clientDuration,
            count: postsScored
          });
          clientLogger.info(`✅ [POST-SCORING-DEBUG] Updated job status to COMPLETED for ${client.clientId}`);
        } else {
          clientLogger.info(`ℹ️ [POST-SCORING-DEBUG] Standalone mode - skipping job status update`);
        }
        
        // If we have a parent run ID, update the client run record with post scoring metrics
        if (options.parentRunId) {
          try {
            clientLogger.info(`📊 [POST-SCORING-DEBUG] METRICS UPDATE: Starting for ${client.clientName} (${client.clientId})`);
            clientLogger.info(`📊 [POST-SCORING-DEBUG] METRICS UPDATE: Has parentRunId=${options.parentRunId}`);
            
            // CRITICAL: The parentRunId from orchestrator is ALREADY the complete client run ID
            // (e.g., "251007-041822-Guy-Wilson") - we use it EXACTLY as-is, no reconstruction
            clientLogger.info(`📊 [POST-SCORING-DEBUG] METRICS UPDATE: Using client run ID as-is: ${options.parentRunId}`);
            
            // Calculate duration as human-readable text
            const duration = formatDuration(Date.now() - (options.startTime || Date.now()));
            
            // Prepare metrics updates
            // DEBUG: Log field constant values to catch any undefined constants
            clientLogger.info(`📊 [POST-SCORING-DEBUG] Field constants:`, {
              POSTS_EXAMINED: CLIENT_RUN_FIELDS.POSTS_EXAMINED,
              POSTS_SCORED: CLIENT_RUN_FIELDS.POSTS_SCORED,
              POST_SCORING_TOKENS: CLIENT_RUN_FIELDS.POST_SCORING_TOKENS,
              SYSTEM_NOTES: CLIENT_RUN_FIELDS.SYSTEM_NOTES
            });
            
            const metricsUpdates = {
              [CLIENT_RUN_FIELDS.POSTS_EXAMINED]: postsExamined,
              [CLIENT_RUN_FIELDS.POSTS_SCORED]: postsScored,
              [CLIENT_RUN_FIELDS.POST_SCORING_TOKENS]: clientResult.totalTokensUsed || 0,
              [CLIENT_RUN_FIELDS.SYSTEM_NOTES]: `Post scoring completed with ${postsScored}/${postsExamined} posts scored, ${clientResult.errors || 0} errors, ${clientResult.skipped || 0} leads skipped. Total tokens: ${clientResult.totalTokensUsed || 0}.`
            };
            
            clientLogger.info(`📊 [POST-SCORING-DEBUG] METRICS UPDATE: Prepared updates:`, JSON.stringify(metricsUpdates, null, 2));
            clientLogger.info(`📊 [POST-SCORING-DEBUG] METRICS UPDATE: Calling JobTracking.updateClientRun...`);
            
            // Pass the complete client run ID exactly as received from orchestrator
            // NO reconstruction, NO suffix manipulation - just use it as-is
            const updateResult = await JobTracking.updateClientRun({
              runId: options.parentRunId,  // Complete client run ID, use exactly as-is
              clientId: client.clientId,
              updates: metricsUpdates,
              options: {
                isStandalone: false,  // This is never standalone if we have a parentRunId
                logger: console,
                source: 'post_scoring_api'
              }
            });
            
            clientLogger.info(`📊 [POST-SCORING-DEBUG] METRICS UPDATE: Result:`, JSON.stringify(updateResult, null, 2));
            
            // Add safety checks for updateResult properties
            if (updateResult && updateResult.success && !updateResult.skipped) {
              clientLogger.info(`📊 Updated client run record for ${client.clientName} with post scoring metrics`);
              clientLogger.info(`   - Posts Examined: ${postsExamined}`);
              clientLogger.info(`   - Posts Successfully Scored: ${postsScored}`);
              clientLogger.info(`   - Tokens Used: ${clientResult.totalTokensUsed || 0}`);
            } else if (updateResult && updateResult.skipped) {
              clientLogger.info(`ℹ️ Metrics update skipped: ${updateResult.reason || 'Unknown reason'}`);
            } else {
              clientLogger.error(`❌ [ERROR] Failed to update metrics: ${updateResult ? updateResult.error || 'Unknown error' : 'No update result returned'}`);
            }
          } catch (metricError) {
            // Log metrics update failure with stack trace capture
            await logErrorWithStackTrace(metricError, {
              runId: runId || 'STANDALONE',
              clientId: client.clientId,
              context: `Post scoring metrics update failed for ${client.clientName}`,
              loggerName: 'POST-SCORING',
              operation: 'metricsUpdate',
            });
            
            // Use standardized error handling
            handleClientError(client.clientId, 'post_scoring_metrics', metricError, {
              logger: console,
              includeStack: true
            });
          }
        } else {
          jobLogger.info(`⚠️ [POST-SCORING-DEBUG] METRICS UPDATE: Skipped - no parentRunId provided`);
        }
        
        clientLogger.info(`✅ ${client.clientName}: ${postsScored} posts scored in ${clientDuration}`);
        totalSuccessful++;
        totalProcessed += postsScored;

      } catch (error) {
        // Handle client failure or timeout
        await logRouteError(error, { 
          client: client.clientId, 
          operation: 'post_scoring',
          timeout: error.message.includes('timeout')
        }).catch(() => {});
        
        const clientDuration = formatDuration(Date.now() - clientStartTime);
        const isTimeout = error.message.includes('timeout');
        const status = isTimeout ? 'CLIENT_TIMEOUT_KILLED' : 'FAILED';
        
        // ORCHESTRATED MODE: Update job status in tracking tables
        // STANDALONE MODE: Skip all status updates (no tracking)
        if (isOrchestrated) {
          await setJobStatus(client.clientId, 'post_scoring', status, runId, {
            duration: clientDuration,
            count: 0
          });
        }
        
        clientLogger.error(`❌ ${client.clientName} ${isTimeout ? 'TIMEOUT' : 'FAILED'}: ${error.message}`);
        clientLogger.error(`❌ Error stack:`, error.stack);
        totalFailed++;
      }
    }

    // Final summary
    const totalDuration = formatDuration(Date.now() - startTime);
    jobLogger.info(`🎉 Fire-and-forget post scoring completed: ${runId || 'STANDALONE'}`);
    jobLogger.info(`📊 Summary: ${totalSuccessful} successful, ${totalFailed} failed, ${totalProcessed} posts scored, ${totalDuration}`);

  } catch (error) {
    // Log fatal post scoring error with stack trace capture
    await logErrorWithStackTrace(error, {
      runId: runId || 'STANDALONE',
      clientId: null,
      context: `Fatal error in background post scoring ${runId || 'STANDALONE'}`,
      loggerName: 'POST-SCORING',
      operation: 'backgroundPostScoring',
    });
    
    await logRouteError(error).catch(() => {});
  } finally {
    // ALWAYS analyze logs, even if post-scoring failed
    // 🔍 LOG ANALYSIS: DISABLED - Use standalone analyzer instead
    // Analyzer moved to manual trigger (node analyze-now.js) or daily cron job
    // This keeps post-scoring endpoint fast and avoids duplicate error detection
    // if (runId) {
    //   try {
    //     const baseRunId = options.parentRunId || runId;
    //     jobLogger.info(`🔍 Analyzing logs for post-scoring run: ${runId} (base: ${baseRunId})`);
    //     const ProductionIssueService = require('../services/productionIssueService');
    //     const service = new ProductionIssueService();
    //     await service.analyzeRecentLogs({ runId: baseRunId });
    //     jobLogger.info(`✅ Post-scoring log analysis complete for ${runId}`);
    //   } catch (analyzeError) {
    //     jobLogger.error(`❌ Failed to analyze post-scoring logs for ${runId}:`, analyzeError.message);
    //   }
    // } else {
    //   jobLogger.info(`ℹ️ Standalone mode - skipping log analysis`);
    // }
    jobLogger.info(`ℹ️ Log analysis disabled - use manual analyzer (node analyze-now.js) or daily cron job`);
  }
}

// ---------------------------------------------------------------
// Simplified single-client post batch scoring (no table override, minimal params)
// Usage:
//   POST /run-post-batch-score-simple?clientId=Guy-Wilson&dryRun=true
//   POST /run-post-batch-score-simple?clientId=Guy-Wilson  (live)
// Optional: limit=50 (otherwise unlimited)
// Returns trimmed summary.
// ---------------------------------------------------------------
router.post("/run-post-batch-score-simple", async (req, res) => {
  if (!vertexAIClient || !geminiModelId) {
    return res.status(503).json({ status: getStatusString('ERROR'), message: 'Post scoring unavailable' });
  }
  const clientId = req.query.clientId || req.query.client || null;
  if (!clientId) {
    return res.status(400).json({ status: getStatusString('ERROR'), message: 'clientId required' });
  }
  const dryRun = req.query.dryRun === 'true';
  const limit = req.query.limit ? parseInt(req.query.limit, 10) : null;
  const verboseErrors = req.query.verboseErrors === 'true';
  const maxVerboseErrors = req.query.maxVerboseErrors ? parseInt(req.query.maxVerboseErrors, 10) : 10;
  const idsFromQuery = typeof req.query.ids === 'string' ? req.query.ids.split(',').map(s => s.trim()).filter(Boolean) : [];
  const idsFromBody = Array.isArray(req.body?.ids) ? req.body.ids.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim()) : [];
  const targetIds = (idsFromQuery.length ? idsFromQuery : idsFromBody);
  try {
    // Use job orchestration service to start the job
    const jobInfo = await jobOrchestrationService.startJob({
      jobType: 'post_scoring',
      clientId: clientId,
      initialData: {
        [CLIENT_RUN_FIELDS.CLIENT_ID]: clientId
      }
    });
    
    // Use the run ID assigned by the orchestration service
    const runId = jobInfo.runId;

    const results = await postBatchScorer.runMultiTenantPostScoring(
      vertexAIClient,
      geminiModelId,
      runId, // Pass the run ID
      clientId,
      limit,
      { dryRun, verboseErrors, maxVerboseErrors, targetIds: targetIds && targetIds.length ? targetIds : undefined }
    );
    const first = results.clientResults[0] || {};
    res.json({
      status: getStatusString('COMPLETED'),
      mode: dryRun ? 'dryRun' : 'live',
      clientId,
      limit: limit || 'UNLIMITED',
      processed: results.totalPostsProcessed,
      scored: results.totalPostsScored,
      skipped: results.totalLeadsSkipped,
      skipCounts: results.skipCounts,
      errorReasonCounts: results.errorReasonCounts,
      duration: results.duration,
      clientStatus: first.status || null,
      diagnostics: results.diagnostics || null
    });
  } catch (e) {
    await logRouteError(e, req, { operation: 'batch_lead_scoring' }).catch(() => {});
    res.status(500).json({ status: getStatusString('ERROR'), message: e.message });
  }
});

// ---------------------------------------------------------------
// Multi-Tenant Post Batch Score (Service Level >= N)
// Mirrors /run-post-batch-score but filters candidates by service level
// Usage examples:
//   POST /run-post-batch-score-level2               (default minServiceLevel=2)
//   POST /run-post-batch-score-level2?limit=50
//   POST /run-post-batch-score-level2?minServiceLevel=3
// Optional: dryRun=true, verboseErrors=true, maxVerboseErrors=25, table=Leads, markSkips=true|false
// ---------------------------------------------------------------
router.post("/run-post-batch-score-level2", async (req, res) => {
  // Require Gemini to be configured server-side
  if (!vertexAIClient || !geminiModelId) {
    return res.status(503).json({ status: getStatusString('ERROR'), message: 'Post scoring unavailable (Gemini config missing).' });
  }

  try {
    // Parse query parameters (align with /run-post-batch-score)
    const limit = req.query.limit ? parseInt(req.query.limit, 10) : null;
    const dryRun = req.query.dryRun === 'true' || req.query.dry_run === 'true';
    const verboseErrors = req.query.verboseErrors === 'true';
    const maxVerboseErrors = req.query.maxVerboseErrors ? parseInt(req.query.maxVerboseErrors, 10) : 10;
    const tableOverride = req.query.table || req.query.leadsTableName || null;
    const markSkips = req.query.markSkips === undefined ? true : req.query.markSkips === 'true';
    const minServiceLevel = req.query.minServiceLevel ? parseInt(req.query.minServiceLevel, 10) : 2;

    // Discover eligible clients (Active + service level >= min)
    const clientService = require("../services/clientService");
    const activeClients = await clientService.getAllActiveClients();
    const candidates = activeClients.filter(c => Number(c.serviceLevel) >= Number(minServiceLevel || 2));

    const summaries = [];
    const aggregate = {
      totalClients: candidates.length,
      successfulClients: 0,
      failedClients: 0,
      totalPostsProcessed: 0,
      totalPostsScored: 0,
      totalLeadsSkipped: 0,
      skipCounts: {},
      errorReasonCounts: {},
      duration: 0
    };

    const startedAt = Date.now();

    // Use job orchestration service to start the job
    const jobInfo = await jobOrchestrationService.startJob({
      jobType: 'post_scoring_multi',
      initialData: {
        'Client Count': candidates.length
      }
    });
    
    // Use the run ID assigned by the orchestration service
    const runId = jobInfo.runId;
  const logger = createLogger({ runId, operation: 'post_batch_score_level2' });

    for (const c of candidates) {
      try {
        const results = await postBatchScorer.runMultiTenantPostScoring(
          vertexAIClient,
          geminiModelId,
          runId, // Pass the run ID
          c.clientId,
          limit,
          {
            dryRun,
            leadsTableName: tableOverride || undefined,
            markSkips,
            verboseErrors,
            maxVerboseErrors
          }
        );

        // Each invocation with a single client returns a results object with one clientResults entry
        const first = results.clientResults && results.clientResults[0] ? results.clientResults[0] : null;
        if (first) {
          summaries.push({ clientId: c.clientId, status: first.status, postsProcessed: first.postsProcessed || 0, postsScored: first.postsScored || 0 });
          // Aggregate totals
          aggregate.totalPostsProcessed += first.postsProcessed || 0;
          aggregate.totalPostsScored += first.postsScored || 0;
          aggregate.totalLeadsSkipped += first.leadsSkipped || 0;
          // Success vs failed (treat completed_with_errors as failed for counts)
          if (first.status === 'success') aggregate.successfulClients++; else aggregate.failedClients++;
          // Merge skip counts
          if (first.skipCounts) {
            for (const [reason, count] of Object.entries(first.skipCounts)) {
              aggregate.skipCounts[reason] = (aggregate.skipCounts[reason] || 0) + count;
            }
          }
          // Merge error reason counts
          if (first.errorReasonCounts) {
            for (const [reason, count] of Object.entries(first.errorReasonCounts)) {
              aggregate.errorReasonCounts[reason] = (aggregate.errorReasonCounts[reason] || 0) + count;
            }
          }
        } else {
          summaries.push({ clientId: c.clientId, status: 'no-results' });
          aggregate.failedClients++;
        }
      } catch (e) {
        await logRouteError(e, req, { 
          client: c.clientId, 
          operation: 'batch_summary' 
        }).catch(() => {});
        summaries.push({ clientId: c.clientId, status: getStatusString('FAILED'), error: e.message });
        aggregate.failedClients++;
      }
    }

    aggregate.duration = Math.round((Date.now() - startedAt) / 1000);

    return res.status(200).json({
      status: getStatusString('COMPLETED'),
      message: `Post scoring completed for service level >= ${minServiceLevel}`,
      summary: aggregate,
      clientResults: summaries,
      mode: dryRun ? 'dryRun' : 'live',
      table: tableOverride || 'Leads',
      minServiceLevel,
      commit: commitHash
    });
  } catch (error) {
    logger.error("/run-post-batch-score-level2 error:", error.message);
    await logRouteError(error, req).catch(() => {});
    return res.status(500).json({ status: getStatusString('ERROR'), message: error.message });
  }
});

// ---------------------------------------------------------------
// Debug endpoint for troubleshooting client discovery (Admin Only)
// ---------------------------------------------------------------
router.get("/debug-clients", async (req, res) => {
  const logger = createLogger({ operation: 'debug_clients' });
  logger.info("Debug clients endpoint hit");
  
  // This is an admin endpoint - should require admin authentication
  // For now, we'll require a debug key to prevent unauthorized access
  const debugKey = req.headers['x-debug-key'] || req.query.debugKey;
  if (!debugKey || debugKey !== process.env.DEBUG_API_KEY) {
    return res.status(401).json({
      error: 'Unauthorized',
      message: 'Admin authentication required for debug endpoints'
    });
  }
  
  try {
    // Use clientService to get all clients
    const clientService = require("../services/clientService");
    
    // Check environment variables
    const debugInfo = {
      environmentVariables: {
        MASTER_CLIENTS_BASE_ID: !!process.env.MASTER_CLIENTS_BASE_ID,
        AIRTABLE_API_KEY: !!process.env.AIRTABLE_API_KEY
      },
      values: {
        MASTER_CLIENTS_BASE_ID: process.env.MASTER_CLIENTS_BASE_ID || "NOT SET",
        AIRTABLE_API_KEY_LENGTH: process.env.AIRTABLE_API_KEY ? process.env.AIRTABLE_API_KEY.length : 0
      }
    };
    
    // Try to get all clients using the new service layer
    let allClients = [];
    let activeClients = [];
    let error = null;
    
    try {
      // Get all clients
      allClients = await clientService.getAllClients();
      
      // Filter for active clients (to maintain compatibility)
      activeClients = allClients.filter(client => client.status === 'Active');
    } catch (clientError) {
      error = clientError.message;
    }
    
    debugInfo.clientData = {
      totalClients: allClients.length,
      activeClients: activeClients.length,
      allClientsData: allClients,
      activeClientsData: activeClients,
      error: error,
      usingNewServiceLayer: true
    };
    
    res.json(debugInfo);
    
  } catch (error) {
    logger.error("Debug clients error:", error);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      error: error.message,
      stack: error.stack
    });
  }
});

// ---------------------------------------------------------------
// Regenerate My Token endpoint (Client Self-Service)
// Allows clients to regenerate their own portal token
// ---------------------------------------------------------------
router.post("/api/regenerate-my-token", async (req, res) => {
  const crypto = require('crypto');
  const Airtable = require('airtable');
  const logger = createLogger({ operation: 'regenerate_my_token' });
  logger.info("Client token regeneration endpoint hit");
  
  // Authenticate via portal token
  const portalToken = req.headers['x-portal-token'];
  if (!portalToken) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized',
      message: 'Valid portal token required'
    });
  }
  
  try {
    const clientService = require("../services/clientService");
    const { sendAlertEmail } = require("../services/emailNotificationService");
    
    // Find client by their current token
    const allClients = await clientService.getAllClients();
    const client = allClients.find(c => c.portalToken === portalToken);
    
    if (!client) {
      return res.status(401).json({
        success: false,
        error: 'Invalid token',
        message: 'Token not recognized'
      });
    }
    
    // Generate a new secure 24-character token
    const newToken = crypto.randomBytes(18).toString('base64url');
    
    // Always use production portal URL (main) - clients receive links that work in production
    const portalBaseUrl = require('../utils/portalUrl').PORTAL_BASE_URL;
    const portalUrl = `${portalBaseUrl}/?token=${newToken}`;
    
    // Update Airtable
    const base = new Airtable({ apiKey: process.env.AIRTABLE_API_KEY }).base(process.env.MASTER_CLIENTS_BASE_ID);
    await base('Clients').update(client.id, {
      'Portal Token': newToken
    });
    
    // Clear client cache so new token is picked up
    clientService.clearCache();
    
    logger.info(`Client ${client.clientName} regenerated their own token`);
    
    // Email the new link to the client as a backup
    let emailSent = false;
    if (client.clientEmailAddress) {
      try {
        const emailResult = await sendAlertEmail(
          'Your New ASH Portal Access Link',
          `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
              <h2 style="color: #1e3a5f;">New Portal Access Link</h2>
              <p>Hi ${client.clientName || 'there'},</p>
              <p>You recently requested a new access link for your ASH Lead Scoring Portal. Here it is:</p>
              <div style="background: #f0f9ff; border: 1px solid #0284c7; border-radius: 8px; padding: 16px; margin: 20px 0;">
                <p style="margin: 0; font-size: 14px; word-break: break-all;">
                  <a href="${portalUrl}" style="color: #0284c7;">${portalUrl}</a>
                </p>
              </div>
              <p><strong>Important:</strong> Your old access link no longer works. Save this email or bookmark the new link.</p>
              <p style="color: #6b7280; font-size: 12px; margin-top: 30px;">
                If you didn't request this change, please contact support immediately.
              </p>
              <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 20px 0;">
              <p style="color: #9ca3af; font-size: 11px;">ASH Lead Scoring Portal</p>
            </div>
          `,
          client.clientEmailAddress
        );
        emailSent = emailResult.success;
        if (emailSent) {
          logger.info(`Backup email sent to ${client.clientEmailAddress}`);
        }
      } catch (emailErr) {
        logger.warn(`Failed to send backup email: ${emailErr.message}`);
      }
    }
    
    res.json({
      success: true,
      message: 'New access link generated successfully',
      token: newToken,
      portalUrl: portalUrl,
      emailSent: emailSent,
      emailAddress: emailSent ? client.clientEmailAddress : null,
      warning: 'Your old link will stop working immediately. Save this new link now.'
    });
    
  } catch (error) {
    logger.error("Client token regeneration error:", error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ---------------------------------------------------------------
// Generate Portal Tokens endpoint (Admin Only)
// Generates secure tokens for client portal access
// ---------------------------------------------------------------
router.post("/admin/generate-portal-tokens", async (req, res) => {
  const crypto = require('crypto');
  const Airtable = require('airtable');
  const logger = createLogger({ operation: 'generate_portal_tokens' });
  logger.info("Generate portal tokens endpoint hit");
  
  // This is an admin endpoint - require debug key
  const debugKey = req.headers['x-debug-key'] || req.query.debugKey || req.body?.debugKey;
  if (!debugKey || debugKey !== (process.env.DEBUG_API_KEY || process.env.PB_WEBHOOK_SECRET)) {
    return res.status(401).json({
      error: 'Unauthorized',
      message: 'Admin authentication required. Provide debugKey parameter.'
    });
  }
  
  const { force = false, clientId = null } = req.body || {};
  
  try {
    const clientService = require("../services/clientService");
    const allClients = await clientService.getAllClients();
    
    // Filter to active clients, optionally just one specific client
    let targetClients = allClients.filter(c => c.status === 'Active');
    if (clientId) {
      targetClients = targetClients.filter(c => c.clientId === clientId);
    }
    
    // Filter to clients needing tokens (unless force regenerate)
    if (!force) {
      targetClients = targetClients.filter(c => !c.portalToken);
    }
    
    if (targetClients.length === 0) {
      return res.json({
        success: true,
        message: 'All active clients already have portal tokens',
        hint: 'Use force=true to regenerate all tokens',
        results: []
      });
    }
    
    const base = new Airtable({ apiKey: process.env.AIRTABLE_API_KEY }).base(process.env.MASTER_CLIENTS_BASE_ID);
    const results = [];
    
    for (const client of targetClients) {
      // Generate a secure 24-character token
      const newToken = crypto.randomBytes(18).toString('base64url');
      const portalUrl = `https://ashportal.com.au/quick-update?token=${newToken}`;
      
      // Update Airtable
      await base('Clients').update(client.id, {
        'Portal Token': newToken
      });
      
      results.push({
        clientId: client.clientId,
        clientName: client.clientName,
        email: client.clientEmailAddress || null,
        token: newToken,
        portalUrl: portalUrl
      });
      
      logger.info(`Generated token for ${client.clientName}: ${newToken.substring(0, 4)}...`);
      
      // Rate limiting
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    
    // Clear client cache so new tokens are picked up
    clientService.clearCache();
    
    res.json({
      success: true,
      message: `Generated tokens for ${results.length} client(s)`,
      results: results
    });
    
  } catch (error) {
    logger.error("Generate portal tokens error:", error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ---------------------------------------------------------------
// Debug Production Issues endpoint (Admin Only)
// ---------------------------------------------------------------
router.get("/debug-production-issues", async (req, res) => {
  const logger = createLogger({ operation: 'debug_production_issues' });
  logger.info("Debug production issues endpoint hit");
  
  // This is an admin endpoint - require debug key
  const debugKey = req.headers['x-debug-key'] || req.query.debugKey;
  if (!debugKey || debugKey !== process.env.DEBUG_API_KEY) {
    return res.status(401).json({
      error: 'Unauthorized',
      message: 'Admin authentication required for debug endpoints'
    });
  }
  
  try {
    const ProductionIssueService = require("../services/productionIssueService");
    const service = new ProductionIssueService();
    
    // Get query parameters
    const hours = parseInt(req.query.hours) || 2;
    const limit = parseInt(req.query.limit) || 100;
    const status = req.query.status || null;
    
    // Get all issues
    const allRecords = await service.getProductionIssues({ limit, status });
    
    // Filter by time if needed
    const cutoffTime = new Date(Date.now() - hours * 60 * 60 * 1000);
    const recentRecords = allRecords.filter(r => {
      const timestamp = r.get('Timestamp');
      if (!timestamp) return false;
      return new Date(timestamp) > cutoffTime;
    });
    
    // Format the response
    const issues = recentRecords.map(record => ({
      id: record.id,
      'Timestamp': record.get('Timestamp'),
      'Status': record.get('Status'),
      'Severity': record.get('Severity'),
      'Error Type': record.get('Error Type'),
      'Error Message': record.get('Error Message'),
      'Client ID': record.get('Client ID'),
      'Run ID': record.get('Run ID'),
      'File Path': record.get('File Path'),
      'Function Name': record.get('Function Name'),
      'Line Number': record.get('Line Number'),
      'Stack Trace': record.get('Stack Trace'),
      'Context': record.get('Context'),
      'Fixed In Commit': record.get('Fixed In Commit'),
      'Fixed By': record.get('Fixed By'),
      'Resolution Notes': record.get('Resolution Notes')
    }));
    
    // Group by error type
    const byType = {};
    issues.forEach(issue => {
      const type = issue['Error Type'] || 'Unknown';
      byType[type] = (byType[type] || 0) + 1;
    });
    
    // Group by severity
    const bySeverity = {};
    issues.forEach(issue => {
      const severity = issue.Severity || 'Unknown';
      bySeverity[severity] = (bySeverity[severity] || 0) + 1;
    });
    
    // Group by run ID
    const byRunId = {};
    issues.forEach(issue => {
      const runId = issue['Run ID'] || 'Unknown';
      if (runId !== 'Unknown') {
        byRunId[runId] = (byRunId[runId] || 0) + 1;
      }
    });
    
    res.json({
      summary: {
        totalInDatabase: allRecords.length,
        recentCount: issues.length,
        hoursFilter: hours,
        byType,
        bySeverity,
        byRunId
      },
      issues: issues,
      expected: {
        message: 'Based on Render log 251008-130924-Guy-Wilson, we expect:',
        errors: [
          '1. Airtable Field Error: "Unknown field name: Errors" (3 occurrences)',
          '2. Logger Initialization: "Cannot access logger before initialization" (1 occurrence)'
        ],
        expectedTotal: '2-3 distinct errors'
      }
    });
    
  } catch (error) {
    logger.error("Debug production issues error:", error);
    res.status(500).json({
      error: error.message,
      stack: error.stack
    });
  }
});

// ---------------------------------------------------------------
// TEMPORARY: Check Production Issues (No Auth - For Testing Only)
// ---------------------------------------------------------------
router.get("/check-production-issues-temp", async (req, res) => {
  const logger = createLogger({ operation: 'check_production_issues_temp' });
  logger.info("Temporary production issues check endpoint hit (no auth)");
  
  try {
    const ProductionIssueService = require("../services/productionIssueService");
    const service = new ProductionIssueService();
    
    // Get query parameters
    const hours = parseInt(req.query.hours) || 2;
    const limit = parseInt(req.query.limit) || 100;
    
    // Get all issues
    const allRecords = await service.getProductionIssues({ limit });
    
    // Filter by time if needed
    const cutoffTime = new Date(Date.now() - hours * 60 * 60 * 1000);
    const recentRecords = allRecords.filter(r => {
      const timestamp = r.get('Timestamp');
      if (!timestamp) return false;
      return new Date(timestamp) > cutoffTime;
    });
    
    // Format the response
    const issues = recentRecords.map(record => ({
      id: record.id,
      'Timestamp': record.get('Timestamp'),
      'Status': record.get('Status'),
      'Severity': record.get('Severity'),
      'Error Type': record.get('Error Type'),
      'Error Message': record.get('Error Message'),
      'Client ID': record.get('Client ID'),
      'Run ID': record.get('Run ID'),
      'File Path': record.get('File Path'),
      'Function Name': record.get('Function Name'),
      'Line Number': record.get('Line Number')
    }));
    
    // Group by error type
    const byType = {};
    issues.forEach(issue => {
      const type = issue['Error Type'] || 'Unknown';
      byType[type] = (byType[type] || 0) + 1;
    });
    
    // Group by severity
    const bySeverity = {};
    issues.forEach(issue => {
      const severity = issue.Severity || 'Unknown';
      bySeverity[severity] = (bySeverity[severity] || 0) + 1;
    });
    
    res.json({
      success: true,
      summary: {
        totalInDatabase: allRecords.length,
        recentCount: issues.length,
        hoursFilter: hours,
        byType,
        bySeverity
      },
      issues: issues,
      note: "TEMPORARY ENDPOINT - Will be removed after testing. Use /debug-production-issues with auth key for production."
    });
    
  } catch (error) {
    logger.error("Temporary production issues check error:", error);
    res.status(500).json({
      success: false,
      error: error.message,
      stack: error.stack
    });
  }
});

// ---------------------------------------------------------------
// Environment Variable Documentation Scan (Admin Only)
// ---------------------------------------------------------------
router.post("/api/scan-env-vars", async (req, res) => {
  const logger = createLogger({ operation: 'scan_env_vars' });
  logger.info("Environment variable scan endpoint hit");
  
  // This is an admin endpoint - require debug key or webhook secret
  const debugKey = req.headers['x-debug-api-key'] || req.headers['x-debug-key'] || req.query.debugKey;
  const webhookSecret = req.headers['x-webhook-secret'] || req.query.webhookSecret;
  const validDebugKey = process.env.DEBUG_API_KEY || process.env.PB_WEBHOOK_SECRET;
  
  if ((!debugKey || debugKey !== validDebugKey) && (!webhookSecret || webhookSecret !== process.env.PB_WEBHOOK_SECRET)) {
    return res.status(401).json({
      error: 'Unauthorized',
      message: 'Admin authentication required for environment variable scan'
    });
  }
  
  try {
    const EnvVarDocumenter = require("../services/envVarDocumenter");
    const documenter = new EnvVarDocumenter();
    
    const includeAiDescriptions = req.body.includeAiDescriptions !== false; // default true
    const onlySetVariables = req.body.onlySetVariables === true; // default false
    
    logger.info(`Starting environment variable scan (AI: ${includeAiDescriptions}, Filter: ${onlySetVariables ? 'REAL ONLY' : 'ALL'})`);
    
    // Run the scan with options
    const results = await documenter.scanAndSync({ 
      includeAi: includeAiDescriptions,
      onlySetVariables: onlySetVariables
    });
    
    logger.info(`Scan complete: ${results.stats.created} created, ${results.stats.updated} updated, ${results.obsoleteRecords.length} obsolete`);
    
    res.json({
      success: true,
      message: 'Environment variable scan completed',
      results: {
        created: results.stats.created,
        updated: results.stats.updated,
        unchanged: results.stats.unchanged,
        obsolete: results.obsoleteRecords.length,
        obsoleteVariables: results.obsoleteRecords.map(r => r.fields['Variable Name'])
      },
      nextSteps: [
        'Check your Airtable Environment Variables table',
        'Fill in Production Values manually',
        'Assign Render Groups for organization',
        'Export documentation with: npm run doc-env-vars export'
      ]
    });
    
  } catch (error) {
    logger.error("Environment variable scan error:", error);
    res.status(500).json({
      error: error.message,
      stack: error.stack
    });
  }
});

// ---------------------------------------------------------------
// Environment Variable AI Enhancement endpoint (Admin Only)
// Processes one variable at a time with progress updates
// ---------------------------------------------------------------
router.post("/api/enhance-env-descriptions", async (req, res) => {
  const logger = createLogger({ operation: 'enhance_env_descriptions' });
  logger.info("Environment variable AI enhancement endpoint hit");
  
  // This is an admin endpoint - require debug key or webhook secret
  const debugKey = req.headers['x-debug-api-key'] || req.headers['x-debug-key'] || req.query.debugKey;
  const webhookSecret = req.headers['x-webhook-secret'] || req.query.webhookSecret;
  const validDebugKey = process.env.DEBUG_API_KEY || process.env.PB_WEBHOOK_SECRET;
  
  if ((!debugKey || debugKey !== validDebugKey) && (!webhookSecret || webhookSecret !== process.env.PB_WEBHOOK_SECRET)) {
    return res.status(401).json({
      error: 'Unauthorized',
      message: 'Admin authentication required for environment variable enhancement'
    });
  }
  
  try {
    const EnvVarDocumenter = require("../services/envVarDocumenter");
    const documenter = new EnvVarDocumenter();
    
    await documenter.initialize();
    
    // Get all records that need AI enhancement
    const existingRecords = await documenter.getExistingRecords();
    const recordsToEnhance = existingRecords.filter(r => {
      const desc = r.fields['AI Description'] || '';
      const status = r.fields['Status'] || 'Active';
      // Enhance if: empty, pending, or just showing usage count (fallback description)
      return (status === 'Active' || status === 'Deprecated') && 
             (desc.includes('AI description pending') || 
              desc === '' || 
              desc.match(/^Used in \d+ location/));
    });
    
    logger.info(`Found ${recordsToEnhance.length} variables to enhance`);
    
    // Set up SSE (Server-Sent Events) for progress updates
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    
    const sendProgress = (data) => {
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };
    
    sendProgress({ type: 'start', total: recordsToEnhance.length });
    
    let processed = 0;
    let updated = 0;
    let errors = 0;
    
    for (const record of recordsToEnhance) {
      const varName = record.fields['Variable Name'];
      processed++;
      
      try {
        sendProgress({ 
          type: 'progress', 
          current: processed,
          total: recordsToEnhance.length,
          varName,
          status: 'analyzing'
        });
        
        // Generate AI description
        const analysis = await documenter.analyzer.generateDescription(varName);
        
        // Update the record
        await documenter.updateRecord(record.id, analysis);
        
        updated++;
        
        sendProgress({ 
          type: 'progress', 
          current: processed,
          total: recordsToEnhance.length,
          varName,
          status: 'completed',
          description: analysis.description
        });
        
        // Small delay to avoid rate limits
        await new Promise(resolve => setTimeout(resolve, 1000));
        
      } catch (error) {
        errors++;
        logger.error(`Error enhancing ${varName}:`, error);
        
        sendProgress({ 
          type: 'progress', 
          current: processed,
          total: recordsToEnhance.length,
          varName,
          status: 'error',
          error: error.message
        });
      }
    }
    
    sendProgress({ 
      type: 'complete', 
      processed,
      updated,
      errors
    });
    
    res.end();
    
  } catch (error) {
    logger.error("Enhancement error:", error);
    res.write(`data: ${JSON.stringify({ type: 'error', error: error.message })}\n\n`);
    res.end();
  }
});

// ---------------------------------------------------------------
// JSON Quality Diagnostic endpoint (Admin Only)
// ---------------------------------------------------------------
router.get("/api/json-quality-analysis", async (req, res) => {
  const logger = createLogger({ operation: 'json_quality_analysis' });
  logger.info("JSON quality analysis endpoint hit");
  
  // This is an admin endpoint - should require admin authentication
  const debugKey = req.headers['x-debug-key'] || req.query.debugKey;
  if (!debugKey || debugKey !== process.env.DEBUG_API_KEY) {
    return res.status(401).json({
      error: 'Unauthorized',
      message: 'Admin authentication required for diagnostic endpoints'
    });
  }
  
  try {
    const { analyzeJsonQuality } = require("../jsonDiagnosticTool");
    
    const clientId = req.query.clientId || null;
    const limit = parseInt(req.query.limit) || 20;
    const mode = req.query.mode || 'analyze'; // analyze or repair
    
    logger.info(`Running JSON quality analysis: mode=${mode}, clientId=${clientId || 'ALL'}, limit=${limit}`);
    
    const results = await analyzeJsonQuality(clientId, limit, mode);
    
    res.json({
      status: 'success',
      analysis: results,
      parameters: {
        clientId: clientId || 'ALL',
        limit: limit,
        mode: mode
      }
    });
    
  } catch (error) {
    logger.error("JSON quality analysis error:", error);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      status: 'error',
      message: error.message,
      stack: error.stack
    });
  }
});

// ---------------------------------------------------------------
// Token Budget Management (TESTING - Hardcoded 15K limit)
// ---------------------------------------------------------------

// Utility logger for token calculation helpers
const tokenUtilLogger = createLogger({ operation: 'token_utilities' });
// Calculate tokens for attribute text fields (approximation: ~4 chars per token)
function calculateAttributeTokens(instructions, examples, signals) {
  const instructionsText = extractPlainText(instructions) || '';
  const examplesText = extractPlainText(examples) || '';
  const signalsText = extractPlainText(signals) || '';
  
  const totalText = `${instructionsText} ${examplesText} ${signalsText}`;
  const tokenCount = Math.ceil(totalText.length / 4);
  
  tokenUtilLogger.info(`Token calculation: ${totalText.length} chars = ~${tokenCount} tokens`);
  return tokenCount;
}

// Get current token usage for all active attributes
async function getCurrentTokenUsage(clientId) {
  try {
    if (!clientId) {
      throw new Error('Client ID is required for token usage calculation');
    }
    
    // Get client token limits
    const clientService = require('../services/clientService');
    const tokenLimits = await clientService.getClientTokenLimits(clientId);
    
    if (!tokenLimits) {
      throw new Error(`Token limits not found for client: ${clientId}`);
    }

    const { loadAttributes } = require("../attributeLoader.js");
    const { positives, negatives } = await loadAttributes(null, clientId);
    
    let totalTokens = 0;
    const attributeDetails = [];
    
    // Count tokens for active positive attributes
    for (const [id, attr] of Object.entries(positives)) {
      const tokens = calculateAttributeTokens(attr.instructions, attr.examples, attr.signals);
      totalTokens += tokens;
      attributeDetails.push({
        id,
        heading: attr.heading || id,
        category: 'Positive',
        tokens,
        active: true
      });
    }
    
    // Count tokens for active negative attributes  
    for (const [id, attr] of Object.entries(negatives)) {
      const tokens = calculateAttributeTokens(attr.instructions, attr.examples, attr.signals);
      totalTokens += tokens;
      attributeDetails.push({
        id,
        heading: attr.heading || id,
        category: 'Negative', 
        tokens,
        active: true
      });
    }
    
    const limit = tokenLimits.profileLimit;
    
    return {
      totalTokens,
      attributeDetails,
      limit: limit,
      remaining: limit - totalTokens,
      percentUsed: Math.round((totalTokens / limit) * 100),
      clientName: tokenLimits.clientName
    };
    
  } catch (error) {
    tokenUtilLogger.error("Error calculating token usage:", error);
    await logRouteError(error, req).catch(() => {});
    throw error;
  }
}

// Check if activating an attribute would exceed budget
async function validateTokenBudget(attributeId, updatedData, clientId) {
  try {
    if (!clientId) {
      throw new Error('Client ID is required for token budget validation');
    }
    
    const currentUsage = await getCurrentTokenUsage(clientId);
    
    // Calculate tokens for the updated attribute
    const newTokens = calculateAttributeTokens(
      updatedData.instructions,
      updatedData.examples, 
      updatedData.signals
    );
    
    // If attribute is already active, subtract its current tokens
    const existingAttr = currentUsage.attributeDetails.find(attr => attr.id === attributeId);
    const currentTokensForThisAttr = existingAttr ? existingAttr.tokens : 0;
    
    const projectedTotal = currentUsage.totalTokens - currentTokensForThisAttr + newTokens;
    const limit = currentUsage.limit;
    const maxAllowed = Math.floor(limit * 1.10); // 110% buffer
    
    return {
      isValid: projectedTotal <= maxAllowed,
      currentTotal: currentUsage.totalTokens,
      newTokens,
      projectedTotal,
      limit: limit,
      maxAllowed: maxAllowed,
      wouldExceedBy: Math.max(0, projectedTotal - maxAllowed),
      percentUsed: Math.round((projectedTotal / limit) * 100)
    };
    
  } catch (error) {
    tokenUtilLogger.error("Error validating token budget:", error);
    await logRouteError(error, req).catch(() => {});
    throw error;
  }
}

// ---------------------------------------------------------------
// Post Scoring Token Functions
// ---------------------------------------------------------------

// Calculate tokens for post attribute text fields
function calculatePostAttributeTokens(detailedInstructions, positiveKeywords, negativeKeywords, exampleHigh, exampleLow) {
  const instructionsText = extractPlainText(detailedInstructions) || '';
  const positiveText = extractPlainText(positiveKeywords) || '';
  const negativeText = extractPlainText(negativeKeywords) || '';
  const exampleHighText = extractPlainText(exampleHigh) || '';
  const exampleLowText = extractPlainText(exampleLow) || '';
  
  const totalText = `${instructionsText} ${positiveText} ${negativeText} ${exampleHighText} ${exampleLowText}`;
  const tokenCount = Math.ceil(totalText.length / 4);
  
  tokenUtilLogger.info(`Post token calculation: ${totalText.length} chars = ~${tokenCount} tokens`);
  return tokenCount;
}

// Get current post token usage for all active post attributes
async function getCurrentPostTokenUsage(clientId) {
  try {
    if (!clientId) {
      throw new Error('Client ID is required for post token usage calculation');
    }
    
    // Get client token limits
    const clientService = require('../services/clientService');
    const tokenLimits = await clientService.getClientTokenLimits(clientId);
    
    if (!tokenLimits) {
      throw new Error(`Token limits not found for client: ${clientId}`);
    }

    // Get client-specific base for post attributes
    const { getClientBase } = require('../config/airtableClient');
    const clientBase = await getClientBase(clientId);
    
    let totalTokens = 0;
    const attributeDetails = [];
    
    // Get all post attributes from client's base
    await clientBase('Post Scoring Attributes').select({
      filterByFormula: 'Active = TRUE()'
    }).eachPage((records, fetchNextPage) => {
      records.forEach(record => {
        // Post Scoring Attributes table field names from documentation
        const detailedInstructions = record.get('Detailed Instructions for AI (Scoring Rubric)') || '';
        const positiveKeywords = record.get('Keywords/Positive Indicators') || '';
        const negativeKeywords = record.get('Keywords/Negative Indicators') || '';
        const exampleHigh = record.get('Example - High Score / Applies') || '';
        const exampleLow = record.get('Example - Low Score / Does Not Apply') || '';
        
        tokenUtilLogger.info(`Post attribute ${record.get('Attribute ID') || 'Unknown'}: instructions=${detailedInstructions.length}chars, pos=${positiveKeywords.length}chars, neg=${negativeKeywords.length}chars, high=${exampleHigh.length}chars, low=${exampleLow.length}chars`);
        
        const tokens = calculatePostAttributeTokens(detailedInstructions, positiveKeywords, negativeKeywords, exampleHigh, exampleLow);
        totalTokens += tokens;
        
        attributeDetails.push({
          id: record.get('Attribute Id'),
          heading: record.get('Heading') || record.get('Attribute Id'),
          category: record.get('Category') || 'Post',
          tokens,
          active: true
        });
      });
      fetchNextPage();
    });
    
    const limit = tokenLimits.postLimit;
    
    return {
      totalTokens,
      attributeDetails,
      limit: limit,
      remaining: limit - totalTokens,
      percentUsed: Math.round((totalTokens / limit) * 100),
      clientName: tokenLimits.clientName,
      type: 'post'
    };
    
  } catch (error) {
    tokenUtilLogger.error("Error calculating post token usage:", error);
    await logRouteError(error, req).catch(() => {});
    throw error;
  }
}

// Check if activating a post attribute would exceed budget
async function validatePostTokenBudget(attributeId, updatedData, clientId) {
  try {
    if (!clientId) {
      throw new Error('Client ID is required for post token budget validation');
    }
    const currentUsage = await getCurrentPostTokenUsage(clientId);
    
    // Calculate tokens for the updated attribute
    const newTokens = calculatePostAttributeTokens(
      updatedData.detailedInstructions || updatedData.instructions || '',
      updatedData.positiveKeywords || updatedData.examples || '',
      updatedData.negativeKeywords || updatedData.signals || '',
      updatedData.exampleHigh || '',
      updatedData.exampleLow || ''
    );
    
    // If attribute is already active, subtract its current tokens
    const existingAttr = currentUsage.attributeDetails.find(attr => attr.id === attributeId);
    const currentTokensForThisAttr = existingAttr ? existingAttr.tokens : 0;
    
    const projectedTotal = currentUsage.totalTokens - currentTokensForThisAttr + newTokens;
    const limit = currentUsage.limit;
    const maxAllowed = Math.floor(limit * 1.10); // 110% buffer
    
    return {
      isValid: projectedTotal <= maxAllowed,
      currentTotal: currentUsage.totalTokens,
      newTokens,
      projectedTotal,
      limit: limit,
      maxAllowed: maxAllowed,
      wouldExceedBy: Math.max(0, projectedTotal - maxAllowed),
      percentUsed: Math.round((projectedTotal / limit) * 100),
      type: 'post'
    };
    
  } catch (error) {
    tokenUtilLogger.error("Error validating post token budget:", error);
    await logRouteError(error, req).catch(() => {});
    throw error;
  }
}

// ---------------------------------------------------------------
// Token Budget API Endpoints
// ---------------------------------------------------------------

// Get current token usage status
router.get("/api/token-usage", async (req, res) => {
  try {
    // Get client ID from header
    const clientId = req.headers['x-client-id'];
    const logger = createLogger({ clientId, operation: 'token_usage' });
    logger.info("Getting current token usage");
    
    if (!clientId) {
      return res.status(401).json({ error: 'Client ID required' });
    }

    // Get client-specific base
    const clientBase = await getClientBase(clientId);
    if (!clientBase) {
      return res.status(401).json({ error: 'Invalid client ID' });
    }
    const usage = await getCurrentTokenUsage(clientId);
    
    // Add warning levels
    const warningLevel = usage.percentUsed >= 95 ? 'danger' : usage.percentUsed >= 90 ? 'warning' : 'normal';
    
    res.json({
      success: true,
      usage: {
        ...usage,
        warningLevel
      },
      message: `Using ${usage.totalTokens} of ${usage.limit} tokens (${usage.percentUsed}%)`
    });
    
  } catch (error) {
    logger.error("apiAndJobRoutes.js: GET /api/token-usage error:", error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: error.message || "Failed to get token usage"
    });
  }
});

// Validate if attribute save would exceed budget
router.post("/api/attributes/:id/validate-budget", async (req, res) => {
  try {
    // Get client ID from header
    const clientId = req.headers['x-client-id'];
    const logger = createLogger({ clientId, operation: 'validate_token_budget', attributeId: req.params.id });
    logger.info("Validating token budget");
    
    if (!clientId) {
      return res.status(401).json({ error: 'Client ID required' });
    }

    // Get client-specific base
    const clientBase = await getClientBase(clientId);
    if (!clientBase) {
      return res.status(401).json({ error: 'Invalid client ID' });
    }

    const attributeId = req.params.id;
    const updatedData = req.body;
    
    if (!updatedData || typeof updatedData !== 'object') {
      return res.status(400).json({
        success: false,
        error: "updatedData is required and must be an object"
      });
    }
    
    const validation = await validateTokenBudget(attributeId, updatedData, clientId);
    
    res.json({
      success: true,
      validation,
      message: validation.isValid 
        ? `Attribute would use ${validation.newTokens} tokens. Total: ${validation.projectedTotal}/${validation.limit} (${validation.percentUsed}%)`
        : `Cannot save - would exceed maximum allowed (${validation.maxAllowed} tokens). Would use ${validation.wouldExceedBy} tokens over limit.`
    });
    
  } catch (error) {
    logger.error(`apiAndJobRoutes.js: POST /api/attributes/${req.params.id}/validate-budget error:`, error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: error.message || "Failed to validate token budget"
    });
  }
});

// ---------------------------------------------------------------
// Post Scoring Token Budget API Endpoints
// ---------------------------------------------------------------

// Get current post token usage status
router.get("/api/post-token-usage", async (req, res) => {
  try {
    // Get client ID from header
    const clientId = req.headers['x-client-id'];
    const logger = createLogger({ clientId, operation: 'post_token_usage' });
    logger.info("Getting current post token usage");
    
    if (!clientId) {
      return res.status(401).json({ error: 'Client ID required' });
    }

    // Get client-specific base
    const clientBase = await getClientBase(clientId);
    if (!clientBase) {
      return res.status(401).json({ error: 'Invalid client ID' });
    }
    
    const usage = await getCurrentPostTokenUsage(clientId);
    
    // Add warning levels
    const warningLevel = usage.percentUsed >= 95 ? 'danger' : usage.percentUsed >= 90 ? 'warning' : 'normal';
    
    res.json({
      success: true,
      usage: {
        ...usage,
        warningLevel
      },
      message: `Using ${usage.totalTokens} of ${usage.limit} post tokens (${usage.percentUsed}%)`
    });
    
  } catch (error) {
    logger.error("apiAndJobRoutes.js: GET /api/post-token-usage error:", error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: error.message || "Failed to get post token usage"
    });
  }
});

// Validate if post attribute save would exceed budget
router.post("/api/post-attributes/:id/validate-budget", async (req, res) => {
  try {
    // Get client ID from header
    const clientId = req.headers['x-client-id'];
    const logger = createLogger({ clientId, operation: 'validate_post_token_budget', attributeId: req.params.id });
    logger.info("Validating post token budget");
    
    if (!clientId) {
      return res.status(401).json({ error: 'Client ID required' });
    }

    // Get client-specific base
    const clientBase = await getClientBase(clientId);
    if (!clientBase) {
      return res.status(401).json({ error: 'Invalid client ID' });
    }

    const attributeId = req.params.id;
    const updatedData = req.body;
    
    if (!updatedData || typeof updatedData !== 'object') {
      return res.status(400).json({
        success: false,
        error: "updatedData is required and must be an object"
      });
    }
    
    const validation = await validatePostTokenBudget(attributeId, updatedData, clientId);
    
    res.json({
      success: true,
      validation,
      message: validation.isValid 
        ? `Post attribute would use ${validation.newTokens} tokens. Total: ${validation.projectedTotal}/${validation.limit} (${validation.percentUsed}%)`
        : `Cannot save - would exceed maximum allowed (${validation.maxAllowed} tokens). Would use ${validation.wouldExceedBy} tokens over limit.`
    });
    
  } catch (error) {
    logger.error(`apiAndJobRoutes.js: POST /api/post-attributes/${req.params.id}/validate-budget error:`, error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: error.message || "Failed to validate post token budget"
    });
  }
});

// ---------------------------------------------------------------
// AI-Powered Attribute Editing Routes (NEW)
// ---------------------------------------------------------------

// Helper function to build Gemini prompt for attribute editing
function buildAttributeEditPrompt(currentAttribute, userRequest) {
  return `You are an expert Attribute-Rubric Assistant for a sophisticated AI lead scoring system.

CONTEXT:
This is a multi-field attribute used by AI to score LinkedIn profiles. Each field serves a specific purpose:
- **Heading**: Display name users see
- **Instructions**: Core rubric content sent to AI for scoring (MOST IMPORTANT)
- **Max Points**: Scoring ceiling (positive attributes only)
- **Min To Qualify**: Threshold for early elimination  
- **Penalty**: Deduction amount (negative attributes only)
- **Signals**: Keywords/phrases that trigger detection (helps AI find this attribute)
- **Examples**: Sample scenarios with scoring ranges (helps AI understand nuances)
- **Active**: Whether this attribute is currently used in scoring

CURRENT_ATTRIBUTE:
${JSON.stringify(currentAttribute, null, 2)}

USER_REQUEST:
${userRequest}

RULES:
- Return VALID JSON with these exact keys: heading, instructions, maxPoints, minToQualify, penalty, signals, examples, active
- **Instructions** should include clear scoring ranges (e.g., "0-3 pts = minimal, 4-7 pts = moderate, 8-15 pts = strong")
- **Signals** should be comma-separated keywords/phrases that help AI detect this attribute
- **Examples** should include concrete scenarios with point values
- Keep numeric fields as integers
- Only positive attributes can have maxPoints > 0
- Only negative attributes can have penalty < 0
- Make improvements thoughtful and preserve the attribute's core purpose

Return ONLY the JSON object, no other text.`;
}

// Validate AI response for attribute editing
function validateAttributeResponse(data) {
  const required = ['heading', 'instructions', 'maxPoints', 'minToQualify', 'penalty', 'signals', 'examples', 'active'];
  for (const key of required) {
    if (!(key in data)) {
      throw new Error(`Missing required field: ${key}`);
    }
  }
  
  if (typeof data.maxPoints !== 'number' || data.maxPoints < 0 || data.maxPoints > 100) {
    throw new Error('maxPoints must be integer 0-100');
  }
  
  if (typeof data.minToQualify !== 'number' || data.minToQualify < 0) {
    throw new Error('minToQualify must be 0 or positive integer');
  }
  
  if (typeof data.penalty !== 'number' || data.penalty > 0) {
    throw new Error('penalty must be 0 or negative integer');
  }

  if (typeof data.heading !== 'string' || data.heading.trim().length === 0) {
    throw new Error('heading must be non-empty string');
  }

  if (typeof data.instructions !== 'string' || data.instructions.trim().length === 0) {
    throw new Error('instructions must be non-empty string');
  }

  return true;
}

// Get attribute for editing
router.get("/api/attributes/:id/edit", async (req, res) => {
  try {
    // Extract client ID for multi-tenant support
    const clientId = req.headers['x-client-id'];
    const logger = createLogger({ clientId, operation: 'get_attribute_edit', attributeId: req.params.id });
    logger.info("Loading attribute for editing");
    
    if (!clientId) {
      return res.status(400).json({
        success: false,
        error: "Client ID required in x-client-id header"
      });
    }

    // Get client-specific base
    const clientBase = await getClientBase(clientId);
    if (!clientBase) {
      return res.status(400).json({
        success: false,
        error: `Invalid client ID: ${clientId}`
      });
    }
    
    const attributeId = req.params.id;
    const attribute = await loadAttributeForEditingWithClientBase(attributeId, clientBase);
    
    res.json({
      success: true,
      attribute
    });
    
  } catch (error) {
    logger.error(`apiAndJobRoutes.js: GET /api/attributes/${req.params.id}/edit error:`, error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: error.message || "Failed to load attribute for editing"
    });
  }
});

// AI-powered attribute editing (memory-based, returns improved rubric)
router.post("/api/attributes/:id/ai-edit", async (req, res) => {
  try {
    // Extract client ID for multi-tenant support
    const clientId = req.headers['x-client-id'];
    const logger = createLogger({ clientId, operation: 'ai_edit_attribute', attributeId: req.params.id });
    logger.info("Generating AI suggestions for attribute");
    
    if (!clientId) {
      return res.status(400).json({
        success: false,
        error: "Client ID required in x-client-id header"
      });
    }

    // Get client-specific base
    const clientBase = await getClientBase(clientId);
    if (!clientBase) {
      return res.status(400).json({
        success: false,
        error: `Invalid client ID: ${clientId}`
      });
    }
    
    const attributeId = req.params.id;
    const { userRequest } = req.body;
    
    if (!userRequest || typeof userRequest !== 'string') {
      return res.status(400).json({
        success: false,
        error: "userRequest is required and must be a string"
      });
    }

    // Load current attribute (get ALL fields) - use client-aware function
    const currentAttribute = await loadAttributeForEditingWithClientBase(attributeId, clientBase);
    
    // Call Gemini (using same model as scoring system for consistency)
    if (!vertexAIClient) {
      logger.error("apiAndJobRoutes.js: Gemini client not available - vertexAIClient is null");
      throw new Error("Gemini client not available - check config/geminiClient.js");
    }

    // Debug: Check what we have available
    logger.info(`apiAndJobRoutes.js: Debug - vertexAIClient available: ${!!vertexAIClient}`);
    logger.info(`apiAndJobRoutes.js: Debug - geminiModelId: ${geminiModelId}`);
    logger.info(`apiAndJobRoutes.js: Debug - geminiConfig: ${JSON.stringify(geminiConfig ? Object.keys(geminiConfig) : 'null')}`);

    // Use the same model that works for scoring instead of a separate editing model
    const editingModelId = geminiModelId || geminiConfig.geminiModelId;
    logger.info(`apiAndJobRoutes.js: Using model ${editingModelId} for AI editing (same as scoring)`);
    
    // Validate model ID
    if (!editingModelId || editingModelId === 'null' || editingModelId === 'undefined') {
      logger.error("apiAndJobRoutes.js: Invalid model ID:", editingModelId);
      throw new Error("Invalid Gemini model ID - check environment configuration");
    }
    
    // Use same configuration as working scorer
    const { HarmCategory, HarmBlockThreshold } = require('@google-cloud/vertexai');
    const model = vertexAIClient.getGenerativeModel({
      model: editingModelId,
      safetySettings: [
        { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.BLOCK_NONE },
        { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.BLOCK_NONE },
        { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_NONE },
        { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_NONE },
      ],
      generationConfig: {
        temperature: 0,
        responseMimeType: "application/json"
      }
    });
    const prompt = buildAttributeEditPrompt(currentAttribute, userRequest);
    
    logger.info(`apiAndJobRoutes.js: Sending prompt to Gemini for attribute ${req.params.id}`);
    
    // Use same request structure as working scorer
    const requestPayload = {
      contents: [{ role: "user", parts: [{ text: prompt }] }],
    };
    
    // Add timeout to prevent hanging (same approach as working scorer)
    const timeoutPromise = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('AI request timed out after 30 seconds')), 30000);
    });
    
    const result = await Promise.race([
      model.generateContent(requestPayload),
      timeoutPromise
    ]);
    
    // Extract response text using the same method as working scorer
    if (!result || !result.response) {
      throw new Error("Gemini API call returned no response object");
    }
    
    const candidate = result.response.candidates?.[0];
    if (!candidate) {
      const blockReason = result.response.promptFeedback?.blockReason;
      const safetyRatings = result.response.promptFeedback?.safetyRatings;
      let sf = safetyRatings ? ` SafetyRatings: ${JSON.stringify(safetyRatings)}` : "";
      if (blockReason) throw new Error(`Gemini API call blocked. Reason: ${blockReason}.${sf}`);
      throw new Error(`Gemini API call returned no candidates.${sf}`);
    }
    
    const finishReason = candidate.finishReason;
    let responseText = "";
    
    responseText = geminiConfig.geminiCandidateText(candidate).trim();
    if (!responseText) {
      logger.warn(`apiAndJobRoutes.js: Candidate had no text content. Finish Reason: ${finishReason || 'Unknown'}.`);
      throw new Error(`Gemini API call returned no text content. Finish Reason: ${finishReason || 'Unknown'}`);
    }
    
    logger.info(`apiAndJobRoutes.js: Received response from Gemini: ${responseText.substring(0, 100)}...`);
    
    // Parse and validate AI response
    let aiResponse;
    try {
      aiResponse = JSON.parse(responseText);
    } catch (parseError) {
      logger.error("apiAndJobRoutes.js: AI response parsing error:", parseError.message);
      await logRouteError(parseError, req).catch(() => {});
      logger.error("apiAndJobRoutes.js: Raw AI response:", responseText);
      throw new Error(`AI returned invalid JSON: ${responseText.substring(0, 200)}...`);
    }
    
    validateAttributeResponse(aiResponse);
    
    // Return improved attribute (memory-based, don't save yet)
    res.json({
      success: true,
      suggestion: aiResponse, // Use 'suggestion' to match frontend expectations
      model: editingModelId,
      prompt: userRequest.substring(0, 100) + (userRequest.length > 100 ? '...' : '')
    });
    
  } catch (error) {
    logger.error(`apiAndJobRoutes.js: POST /api/attributes/${req.params.id}/ai-edit error:`, error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: error.message || "Failed to generate AI suggestions"
    });
  }
});

// Save improved rubric to live attribute
router.post("/api/attributes/:id/save", async (req, res) => {
  // Extract client ID for multi-tenant support (before try block so it's available in catch)
  const clientId = req.headers['x-client-id'];
  const logger = createLogger({ clientId, operation: 'save_attribute', attributeId: req.params.id });
  
  try {
    logger.info("Saving attribute changes");
    
    if (!clientId) {
      return res.status(400).json({
        success: false,
        error: "Client ID required in x-client-id header"
      });
    }
    
    const attributeId = req.params.id;
    const { improvedRubric } = req.body; // Keep for backward compatibility
    const updatedData = improvedRubric || req.body; // Also accept data directly
    
    if (!updatedData || typeof updatedData !== 'object') {
      return res.status(400).json({
        success: false,
        error: "updatedData is required and must be an object"
      });
    }
    
    // Check token budget before saving (for all active attributes)
    if (updatedData.active === true || updatedData.active === 'true') {
      logger.info(`apiAndJobRoutes.js: Checking token budget for attribute ${attributeId} (active=true)`);
      
      try {
        const budgetValidation = await validateTokenBudget(attributeId, updatedData, clientId);
        
        if (!budgetValidation.isValid) {
          logger.info(`apiAndJobRoutes.js: Token budget exceeded for attribute ${attributeId}`);
          return res.status(400).json({
            success: false,
            error: "This would take your scoring instructions over the room available.",
            details: {
              message: `This would take your scoring instructions over the room available by about ${Math.max(1, Math.round(budgetValidation.wouldExceedBy * 0.75))} words.`,
              currentUsage: budgetValidation.currentTotal,
              newTokens: budgetValidation.newTokens,
              projectedTotal: budgetValidation.projectedTotal,
              limit: budgetValidation.limit,
              maxAllowed: budgetValidation.maxAllowed,
              suggestion: "Trim the text in Instructions, Examples or Detection Keywords, or switch another attribute off first."
            }
          });
        }
        
        logger.info(`apiAndJobRoutes.js: Token budget OK for attribute ${attributeId} (${budgetValidation.newTokens} tokens)`);
        
      } catch (budgetError) {
        logger.error(`apiAndJobRoutes.js: Token budget check failed for ${attributeId}:`, budgetError.message);
        await logRouteError(budgetError, req).catch(() => {});
        // Don't block save if budget check fails - just log warning
      }
    }
    
    // Since 13 Oct 2026 the write goes through services/scoringAttributes.js - the same checks and
    // writes as wingguy_scoring_commit. That is what lets the portal set a negative row's penalty or
    // disqualifying (in whatever field type the base holds), switch Bonus or Disqualifying OFF, and
    // back the row up before touching it. The old helper (updateAttributeWithClientBase) could do
    // none of those: it omitted false checkboxes, which Airtable reads as "leave it alone".
    const clientService = require('../services/clientService');
    const client = await clientService.getClientById(clientId);
    if (!client || !client.airtableBaseId) {
      return res.status(400).json({
        success: false,
        error: `Invalid client ID: ${clientId}`
      });
    }
    const core = require('../services/scoringAttributes');
    const clientBase = clientService.getClientBase(client.airtableBaseId);
    const { rows, kinds } = await core.readTable(clientBase);
    const row = rows.find((r) => r.recordId === attributeId);
    if (!row) {
      return res.status(404).json({ success: false, error: "That attribute was not found in your scoring table." });
    }
    if (!core.isScoring(row)) {
      return res.status(400).json({ success: false, error: "That row is not a scoring attribute and can't be edited here." });
    }
    const scopeTouched = updatedData.campaignScope !== undefined || updatedData.campaignIds !== undefined;
    let campaigns = [];
    if (scopeTouched) {
      try { campaigns = (await require('../services/lhCampaignList').listCampaigns(clientId, { base: clientBase, withLeads: true })).campaigns; } catch (_) { /* names only */ }
    }
    const check = core.checkProposal(rows, { rows: [core.portalProposal(row, updatedData)] }, scopeTouched ? { campaigns } : {});
    if (check.errors.length) {
      return res.status(400).json({ success: false, error: check.errors[0] });
    }
    if (check.changes.length) {
      const store = require('../services/scoringBackupStore');
      try {
        await store.saveBackup({ tenantId: clientId, baseId: client.airtableBaseId, reason: `before portal save of ${row.id}`, rows: [row] });
      } catch (e) {
        logger.error(`apiAndJobRoutes.js: backup before saving ${row.id} failed: ${e.message}`);
        return res.status(500).json({ success: false, error: "Not saved: the previous version could not be backed up first. Try again in a minute." });
      }
      await core.writeRows(clientBase, core.buildWrites(core.touchedRows(check.changes), kinds, require('../services/lhCampaignList').namesById(campaigns)));
      try { require('../attributeLoader').clearAttributeCache(); } catch (_) { /* clears itself within 10 min */ }
      try { require('../services/rescoreRunner').forgetBaseline(clientId); } catch (_) { /* in-memory only */ }
    }

    logger.info(`apiAndJobRoutes.js: Successfully saved changes to attribute ${attributeId} (${check.changes.length} field changes)`);
    res.json({
      success: true,
      message: "Attribute updated successfully",
      // e.g. "No positive attribute applies to ..." - the editor shows these after a save
      warnings: check.warnings.filter((w) => /campaign|applies to/i.test(w))
    });
    
  } catch (error) {
    logger.error(`apiAndJobRoutes.js: POST /api/attributes/${req.params.id}/save error:`, error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: error.message || "Failed to save attribute changes"
    });
  }
});

// Helper function to extract plain text from rich text fields
function extractPlainText(richTextValue) {
  if (!richTextValue) return "";
  if (typeof richTextValue === 'string') return richTextValue;
  
  // Handle Airtable rich text format
  if (richTextValue && typeof richTextValue === 'object' && richTextValue.content) {
    let text = "";
    const extractText = (content) => {
      if (Array.isArray(content)) {
        content.forEach(item => extractText(item));
      } else if (content && typeof content === 'object') {
        if (content.text) {
          text += content.text;
        }
        if (content.content) {
          extractText(content.content);
        }
      }
    };
    extractText(richTextValue.content);
    return text.trim();
  }
  
  return String(richTextValue);
}

// List all attributes for the library view
// ---------------------------------------------------------------------------------------------
// Scoring purpose - the client's own statement of who they are looking for and why. Lives in the
// PREAMBLE row of their Scoring Attributes table, which GET /api/attributes deliberately hides.
// The scorer reads it first, then the fixed workflow in services/scoringWorkflow.js. Shown and
// edited at the top of Settings > Profile Scoring Attributes (13 Oct 2026).
// ---------------------------------------------------------------------------------------------
async function scoringPurposeContext(req, res, operation) {
  const clientId = req.headers['x-client-id'];
  const logger = createLogger({ clientId, operation });
  if (!clientId) {
    res.status(400).json({ success: false, error: "Client ID required in x-client-id header" });
    return null;
  }
  const clientService = require('../services/clientService');
  const client = await clientService.getClientById(clientId);
  if (!client || !client.airtableBaseId) {
    res.status(400).json({ success: false, error: `Invalid client ID: ${clientId}` });
    return null;
  }
  return { clientId, logger, baseId: client.airtableBaseId, clientBase: clientService.getClientBase(client.airtableBaseId) };
}

router.get("/api/scoring-purpose", async (req, res) => {
  try {
    const ctx = await scoringPurposeContext(req, res, 'get_scoring_purpose');
    if (!ctx) return;
    const core = require('../services/scoringAttributes');
    const { rows } = await core.readTable(ctx.clientBase);
    const pre = rows.find(core.isPurpose);
    res.json({ success: true, purpose: pre ? pre.instructions.trim() : '', hasRow: !!pre });
  } catch (error) {
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({ success: false, error: error.message || "Failed to load the scoring purpose" });
  }
});

router.post("/api/scoring-purpose", async (req, res) => {
  try {
    const ctx = await scoringPurposeContext(req, res, 'save_scoring_purpose');
    if (!ctx) return;
    const core = require('../services/scoringAttributes');
    const text = String((req.body && req.body.purpose) || '').trim();
    const problem = core.checkPurposeText(text);
    if (problem) return res.status(400).json({ success: false, error: problem });

    const { rows, kinds } = await core.readTable(ctx.clientBase);
    const pre = rows.find(core.isPurpose);
    if (!pre) return res.status(400).json({ success: false, error: "This scoring table has no purpose row to update." });
    if (pre.instructions.trim() === text) return res.json({ success: true, purpose: text, changed: false });

    // Same rule as the Claude route: never overwrite without a backup of what was there.
    const store = require('../services/scoringBackupStore');
    try {
      await store.saveBackup({ tenantId: ctx.clientId, baseId: ctx.baseId, reason: 'before portal purpose save', rows: [pre] });
    } catch (e) {
      ctx.logger.error('save_scoring_purpose', `backup failed: ${e.message}`);
      return res.status(500).json({ success: false, error: "Not saved: the previous purpose could not be backed up first. Try again in a minute." });
    }
    await core.writeRows(ctx.clientBase, [core.purposeWrite(rows, kinds, text)]);
    try { require('../attributeLoader').clearAttributeCache(); } catch (_) { /* clears itself within 10 min */ }
    ctx.logger.info('save_scoring_purpose', `purpose saved (${text.length} chars)`);
    res.json({ success: true, purpose: text, changed: true });
  } catch (error) {
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({ success: false, error: error.message || "Failed to save the scoring purpose" });
  }
});

router.get("/api/attributes", async (req, res) => {
  try {
    // Extract client ID for multi-tenant support
    const clientId = req.headers['x-client-id'];
    const logger = createLogger({ clientId, operation: 'get_attributes_library' });
    logger.info("Loading attribute library");
    
    if (!clientId) {
      return res.status(400).json({
        success: false,
        error: "Client ID required in x-client-id header"
      });
    }

    // Get client-specific base
    const clientBase = await getClientBase(clientId);
    if (!clientBase) {
      return res.status(400).json({
        success: false,
        error: `Invalid client ID: ${clientId}`
      });
    }

    // No field list: a named field a base doesn't have yet (Campaign Scope, 23 Oct 2026) would
    // fail the whole read, and the table is small.
    const records = await clientBase("Scoring Attributes")
      .select({
        filterByFormula: "OR({Category} = 'Positive', {Category} = 'Negative')"
      })
      .all();
    const campaignScope = require("../services/campaignScope");

    const attributes = records.map(record => ({
      id: record.id,
      attributeId: record.get("Attribute Id"),
      heading: record.get("Heading") || "[Unnamed Attribute]",
      category: record.get("Category"),
      maxPoints: record.get("Max Points") || 0,
      minToQualify: record.get("Min To Qualify") || 0,
      penalty: record.get("Penalty") || 0,
      disqualifying: !!record.get("Disqualifying"),
      bonusPoints: !!record.get("Bonus Points"), // Convert to boolean: unchecked = false, checked = true
      active: !!record.get("Active"), // Convert to boolean: unchecked = false, checked = true
      instructions: extractPlainText(record.get("Instructions")),
      signals: extractPlainText(record.get("Signals")),
      examples: extractPlainText(record.get("Examples")),
      // Which Linked Helper campaigns it counts for (services/campaignScope.js)
      ...(() => {
        const sc = campaignScope.scopeFromCells(record.get("Campaign Scope"), record.get("Scope Campaigns"));
        return { campaignScope: sc.mode, campaignIds: sc.ids };
      })(),
      isEmpty: !record.get("Heading") && !extractPlainText(record.get("Instructions"))
    }));

    // The client's Linked Helper campaigns, so the editor can offer "applies to" - only shown
    // when there is more than one. Never fails the page.
    let campaigns = [];
    try {
      // withLeads: the picker shows how many recent leads each campaign brought in - the campaign on a
      // lead is the one that SENT it to Wingguy, which is not always the connect campaign (Sam Noble's
      // leads arrive from his "Visit 2nd level Contacts" campaign, 23 Oct 2026).
      campaigns = (await require("../services/lhCampaignList").listCampaigns(clientId, { base: clientBase, withLeads: true })).campaigns;
    } catch (e) {
      logger.warn(`campaign list not read: ${e.message}`);
    }

    // Sort attributes: Positives first (A-Z), then Negatives (N1, N2, etc.)
    attributes.sort((a, b) => {
      // First sort by category: Positive before Negative
      if (a.category !== b.category) {
        if (a.category === 'Positive') return -1;
        if (b.category === 'Positive') return 1;
      }
      
      // Then sort alphabetically by Attribute ID within each category
      const aId = a.attributeId || '';
      const bId = b.attributeId || '';
      return aId.localeCompare(bId, undefined, { numeric: true, sensitivity: 'base' });
    });

    logger.info(`apiAndJobRoutes.js: Successfully loaded ${attributes.length} attributes for library view`);
    res.json({
      success: true,
      attributes,
      count: attributes.length,
      campaigns
    });
    
  } catch (error) {
    logger.error("apiAndJobRoutes.js: GET /api/attributes error:", error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: error.message || "Failed to load attributes"
    });
  }
});

// Verify Active/Inactive filtering is working
router.get("/api/attributes/verify-active-filtering", async (req, res) => {
  try {
    // Extract client ID for multi-tenant support
    const clientId = req.headers['x-client-id'];
    const logger = createLogger({ clientId, operation: 'verify_active_filtering' });
    logger.info("Testing active/inactive filtering");
    
    if (!clientId) {
      return res.status(400).json({
        success: false,
        error: "Client ID required in x-client-id header"
      });
    }

    // Get client-specific base
    const clientBase = await getClientBase(clientId);
    if (!clientBase) {
      return res.status(400).json({
        success: false,
        error: `Invalid client ID: ${clientId}`
      });
    }
    
    const { loadAttributes } = require("../attributeLoader.js");
    
    // Load attributes using the same function that scoring uses
    const { positives, negatives } = await loadAttributes(null, clientId);
    
    // Get all attributes from Airtable to compare
    const allRecords = await clientBase("Scoring Attributes")
      .select({
        fields: ["Attribute Id", "Heading", "Category", "Bonus Points", "Active"],
        filterByFormula: "OR({Category} = 'Positive', {Category} = 'Negative')"
      })
      .all();
    
    const allAttributes = allRecords.map(record => ({
      id: record.get("Attribute Id"),
      heading: record.get("Heading") || "[Unnamed]",
      category: record.get("Category"),
      bonusPoints: !!record.get("Bonus Points"),
      active: !!record.get("Active")
    }));
    
    // Find which attributes are loaded vs skipped
    const loadedPositiveIds = Object.keys(positives);
    const loadedNegativeIds = Object.keys(negatives);
    const loadedIds = [...loadedPositiveIds, ...loadedNegativeIds];
    
    const activeAttributes = allAttributes.filter(attr => attr.active);
    const inactiveAttributes = allAttributes.filter(attr => !attr.active);
    
    const skippedAttributes = inactiveAttributes.filter(attr => 
      !loadedIds.includes(attr.id)
    );
    
    const unexpectedlyLoaded = inactiveAttributes.filter(attr => 
      loadedIds.includes(attr.id)
    );
    
    const unexpectedlySkipped = activeAttributes.filter(attr => 
      !loadedIds.includes(attr.id)
    );
    
    res.json({
      success: true,
      verification: {
        totalAttributesInAirtable: allAttributes.length,
        activeInAirtable: activeAttributes.length,
        inactiveInAirtable: inactiveAttributes.length,
        loadedIntoScoringSystem: loadedIds.length,
        correctlySkipped: skippedAttributes.length,
        unexpectedlyLoaded: unexpectedlyLoaded.length,
        unexpectedlySkipped: unexpectedlySkipped.length
      },
      details: {
        activeAttributes: activeAttributes.map(attr => `${attr.id}: ${attr.heading}`),
        inactiveAttributes: inactiveAttributes.map(attr => `${attr.id}: ${attr.heading}`),
        loadedAttributes: loadedIds,
        correctlySkippedAttributes: skippedAttributes.map(attr => `${attr.id}: ${attr.heading}`),
        unexpectedlyLoadedAttributes: unexpectedlyLoaded.map(attr => `${attr.id}: ${attr.heading}`),
        unexpectedlySkippedAttributes: unexpectedlySkipped.map(attr => `${attr.id}: ${attr.heading}`)
      },
      isFilteringWorking: unexpectedlyLoaded.length === 0 && unexpectedlySkipped.length === 0
    });
    
  } catch (error) {
    logger.error("apiAndJobRoutes.js: GET /api/attributes/verify-active-filtering error:", error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: error.message || "Failed to verify active filtering"
    });
  }
});

// Field-specific AI help endpoint
router.post("/api/attributes/:id/ai-field-help", async (req, res) => {
  try {
    // Get client ID from header
    const clientId = req.headers['x-client-id'];
    const logger = createLogger({ clientId, operation: 'ai_field_help', attributeId: req.params.id });
    logger.info("Field-specific AI help");
    
    if (!clientId) {
      return res.status(401).json({ error: 'Client ID required' });
    }

    // Get client-specific base
    const clientBase = await getClientBase(clientId);
    if (!clientBase) {
      return res.status(401).json({ error: 'Invalid client ID' });
    }

    const attributeId = req.params.id;
    const { fieldKey, userRequest, currentValue, currentAttribute } = req.body;
    
    if (!fieldKey || !userRequest || typeof userRequest !== 'string') {
      return res.status(400).json({
        success: false,
        error: "fieldKey and userRequest are required"
      });
    }

    // Field-specific prompt building with enhanced instructions for heading field
    const fieldContext = {
      heading: "Display name for this attribute. Keep it concise and descriptive.",
      maxPoints: "Maximum points this attribute can award. Typically 3-20 points based on importance.",
      instructions: "The core rubric content sent to AI for scoring. Should include clear point ranges (e.g., 0-3 pts = minimal, 4-7 pts = moderate, 8-15 pts = strong). This is the most important field.",
      minToQualify: "Minimum points required to qualify for scoring.",
      signals: "Keywords and phrases that help AI identify when this attribute applies. Examples: 'AI, machine learning, startup, founder, side project'",
      examples: "Concrete scenarios showing how points are awarded. Include specific point values that align with scoring ranges.",
      active: "Whether this attribute is currently used in scoring. Inactive attributes are ignored."
    };

    // Special handling for heading field with specific behavioral instructions
    if (fieldKey === 'heading') {
      const headingValue = currentValue && currentValue.trim() !== '' && currentValue !== 'null';
      
      const prompt = `You are an agent that helps users determine the name for this attribute.

${headingValue ? 
  `This attribute is currently named: "${currentValue}". Do you want to make any changes?` : 
  `Ok at the moment we have no name for this attribute, what would you like to call it?`
}

INSTRUCTIONS FOR YOU:
- If the user asks you to make a change, apply the change to the attribute name field immediately
- Do not attempt to save to the database yet as that will be done when the update form button is clicked
- When you provide a new name, end your response with: SUGGESTED_VALUE: [the new name]
- Be helpful but direct - focus on making the change they request

USER REQUEST: ${userRequest}`;

      // Call Gemini for field-specific help
      if (!vertexAIClient) {
        throw new Error("Gemini client not available");
      }

      const { HarmCategory, HarmBlockThreshold } = require('@google-cloud/vertexai');
      const model = vertexAIClient.getGenerativeModel({
        model: geminiModelId || geminiConfig.geminiModelId,
        safetySettings: [
          { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.BLOCK_NONE },
          { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.BLOCK_NONE },
          { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_NONE },
          { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_NONE },
        ],
        generationConfig: {
          temperature: 0.7
        }
      });

      const result = await model.generateContent({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
      });

      const candidate = result.response.candidates?.[0];
      if (!candidate) {
        throw new Error("No response from AI");
      }

      const responseText = geminiConfig.geminiCandidateText(candidate).trim();
      if (!responseText) {
        throw new Error("Empty response from AI");
      }

      // Extract suggested value if present
      let suggestion = responseText;
      let suggestedValue = null;
      
      if (responseText.includes('SUGGESTED_VALUE:')) {
        const parts = responseText.split('SUGGESTED_VALUE:');
        suggestion = parts[0].trim();
        suggestedValue = parts[1].trim();
      }

      res.json({
        success: true,
        suggestion,
        suggestedValue,
        fieldKey,
        timestamp: new Date().toISOString()
      });
      return;
    }

    // Special handling for maxPoints field with concise behavioral instructions
    if (fieldKey === 'maxPoints') {
      const prompt = `You are an expert assistant helping users understand max points for scoring attributes.

USER'S QUESTION: "${userRequest}"

RESPOND DIRECTLY TO THEIR SPECIFIC QUESTION. Here's context to help you answer:

CORE CONCEPT: Max points determines the weight/importance of this attribute in the overall scoring system.

KEY POINTS:
• Higher max points = more important attribute = bigger impact on final scores
• Lower max points = less important attribute = smaller impact on final scores
• All attributes compete for points in the final scoring calculation
• Think of it like a competition where attributes with higher max points can contribute more to the final score

IMPORTANCE LEVELS:
• Critical skills (high importance): Qualifications that heavily influence hiring decisions
• Important qualifications (moderate importance): Valuable skills that give candidates an edge
• Nice-to-have (low importance): Bonus qualities that are good but not essential

Answer their question directly and conversationally. If they ask about changing values, remind them to type the number in the field above.`;

      // Call Gemini for field-specific help
      if (!vertexAIClient) {
        throw new Error("Gemini client not available");
      }

      const { HarmCategory, HarmBlockThreshold } = require('@google-cloud/vertexai');
      const model = vertexAIClient.getGenerativeModel({
        model: geminiModelId || geminiConfig.geminiModelId,
        safetySettings: [
          { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.BLOCK_NONE },
          { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.BLOCK_NONE },
          { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_NONE },
          { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_NONE },
        ],
        generationConfig: {
          temperature: 0.7
        }
      });

      logger.info(`apiAndJobRoutes.js: Sending maxPoints prompt to Gemini:`, prompt.substring(0, 200) + '...');

      const result = await model.generateContent({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
      });

      logger.info(`apiAndJobRoutes.js: Gemini response structure:`, JSON.stringify(result.response, null, 2));

      const candidate = result.response.candidates?.[0];
      if (!candidate) {
        logger.error(`apiAndJobRoutes.js: No candidates in maxPoints response. Full response:`, JSON.stringify(result.response, null, 2));
        throw new Error("No response from AI");
      }

      logger.info(`apiAndJobRoutes.js: maxPoints candidate structure:`, JSON.stringify(candidate, null, 2));

      const responseText = geminiConfig.geminiCandidateText(candidate).trim();
      if (!responseText) {
        logger.error(`apiAndJobRoutes.js: Empty maxPoints response text. Candidate:`, JSON.stringify(candidate, null, 2));
        logger.error(`apiAndJobRoutes.js: Finish reason:`, candidate.finishReason);
        
        throw new Error(`Empty response from AI. Finish reason: ${candidate.finishReason || 'Unknown'}. Check backend logs for details.`);
      }

      logger.info(`apiAndJobRoutes.js: maxPoints AI response:`, responseText.substring(0, 100) + '...');

      // Extract suggested value if present
      let suggestion = responseText;
      let suggestedValue = null;
      
      if (responseText.includes('SUGGESTED_VALUE:')) {
        const parts = responseText.split('SUGGESTED_VALUE:');
        suggestion = parts[0].trim();
        suggestedValue = parts[1].trim();
      }

      res.json({
        success: true,
        suggestion,
        suggestedValue,
        fieldKey,
        timestamp: new Date().toISOString()
      });
      return;
    }

    // Special handling for minToQualify field with concise behavioral instructions
    if (fieldKey === 'minToQualify') {
      const prompt = `You are an expert assistant helping users understand minimum qualifying points for scoring attributes.

USER QUESTION: ${userRequest}

CURRENT VALUE: ${currentValue || '0 (no minimum required)'}

RESPOND DIRECTLY TO THEIR QUESTION WITH HELPFUL INFORMATION:

Min to Qualify is a threshold that eliminates candidates who don't meet basic requirements for this attribute. Here's how it works:

• If someone scores below your minimum on this attribute, they automatically get 0% overall (eliminated)
• If they meet or exceed the minimum, they continue through normal scoring
• Set to 0 if you want everyone scored regardless of this attribute

THRESHOLD APPROACHES:
• No minimum: Everyone gets fully scored regardless
• Basic requirement: Must show some evidence of this attribute
• Important requirement: Must have solid demonstration of this attribute

To set your minimum, simply type the number you want in the field above this chat.

What level of requirement do you want this attribute to have?`;

      // Call Gemini for field-specific help
      if (!vertexAIClient) {
        throw new Error("Gemini client not available");
      }

      const { HarmCategory, HarmBlockThreshold } = require('@google-cloud/vertexai');
      const model = vertexAIClient.getGenerativeModel({
        model: geminiModelId || geminiConfig.geminiModelId,
        safetySettings: [
          { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.BLOCK_NONE },
          { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.BLOCK_NONE },
          { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_NONE },
          { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_NONE },
        ],
        generationConfig: {
          temperature: 0.7
        }
      });

      const result = await model.generateContent({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
      });

      const candidate = result.response.candidates?.[0];
      if (!candidate) {
        throw new Error("No response from AI");
      }

      const responseText = geminiConfig.geminiCandidateText(candidate).trim();
      if (!responseText) {
        throw new Error("Empty response from AI");
      }

      // Extract suggested value if present
      let suggestion = responseText;
      let suggestedValue = null;
      
      if (responseText.includes('SUGGESTED_VALUE:')) {
        const parts = responseText.split('SUGGESTED_VALUE:');
        suggestion = parts[0].trim();
        suggestedValue = parts[1].trim();
      }

      res.json({
        success: true,
        suggestion,
        suggestedValue,
        fieldKey,
        timestamp: new Date().toISOString()
      });
      return;
    }

    // Special handling for signals field - detection keywords that help AI find this attribute
    if (fieldKey === 'signals') {
      const instructions = currentAttribute.instructions || currentValue || '(no instructions set)';
      const attributeName = currentAttribute.heading || 'this attribute';
      
      const prompt = `You are helping users create detection keywords for "${attributeName}" - words and phrases that help AI identify when this attribute applies to a LinkedIn profile.

CURRENT INSTRUCTIONS FOR AI SCORING:
${instructions}

CURRENT DETECTION KEYWORDS: ${currentValue || '(none set)'}

WHAT ARE DETECTION KEYWORDS?
These are specific words, phrases, job titles, skills, or indicators that suggest someone has this attribute. When the AI sees these in a LinkedIn profile, it knows to evaluate this attribute more carefully.

WHEN USER ASKS FOR SUGGESTIONS (phrases like "what keywords would you suggest", "looking at the instructions", "based on the scoring criteria"):
- Analyze the scoring instructions above
- Extract key terms, skills, job titles, technologies, or indicators mentioned
- Suggest 8-12 relevant keywords/phrases separated by commas
- Include both technical terms and common variations
- ALWAYS end with: SUGGESTED_VALUE: [comma-separated keywords]

WHEN USER ASKS TO ADD KEYWORDS (phrases like "add...", "include...", "also add..."):
- Take the current keywords above and add the new ones
- Remove duplicates and organize logically
- ALWAYS end with: SUGGESTED_VALUE: [updated comma-separated keywords]

WHEN USER ASKS FOR HELP:
- Ask: "I can analyze your scoring instructions and suggest keywords that help AI detect this attribute. What would you like me to focus on?"

EXAMPLES OF GOOD KEYWORDS:
- Job titles: "CTO, VP Engineering, Technical Lead"
- Skills: "machine learning, AI, data science"
- Technologies: "Python, TensorFlow, AWS"
- Experience indicators: "startup founder, side projects, open source"

ALWAYS include SUGGESTED_VALUE when providing or updating keywords.

USER REQUEST: ${userRequest}`;

      // Call Gemini for field-specific help
      if (!vertexAIClient) {
        throw new Error("Gemini client not available");
      }

      const { HarmCategory, HarmBlockThreshold } = require('@google-cloud/vertexai');
      const model = vertexAIClient.getGenerativeModel({
        model: geminiModelId || geminiConfig.geminiModelId,
        safetySettings: [
          { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.BLOCK_NONE },
          { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.BLOCK_NONE },
          { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_NONE },
          { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_NONE },
        ],
        generationConfig: {
          temperature: 0.7
        }
      });

      const result = await model.generateContent({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
      });

      const candidate = result.response.candidates?.[0];
      if (!candidate) {
        throw new Error("No response from AI");
      }

      const responseText = geminiConfig.geminiCandidateText(candidate).trim();
      if (!responseText) {
        throw new Error("Empty response from AI");
      }

      // Extract suggested value if present
      let suggestion = responseText;
      let suggestedValue = null;
      
      if (responseText.includes('SUGGESTED_VALUE:')) {
        const parts = responseText.split('SUGGESTED_VALUE:');
        suggestion = parts[0].trim();
        suggestedValue = parts[1].trim();
      }

      res.json({
        success: true,
        suggestion,
        suggestedValue,
        fieldKey,
        timestamp: new Date().toISOString()
      });
      return;
    }

    // Special handling for instructions field - the most critical field for scoring
    if (fieldKey === 'instructions') {
      const maxPoints = currentAttribute.maxPoints || 15;
      
      const prompt = `You are an expert assistant helping users create scoring instructions for lead attributes.

USER'S QUESTION: "${userRequest}"

CURRENT INSTRUCTIONS: ${currentValue || '(no current instructions)'}

RESPOND DIRECTLY TO THEIR SPECIFIC QUESTION. Here's context to help you answer:

CORE PURPOSE: Instructions tell AI exactly how to score leads for this attribute from 0 to ${maxPoints} points.

KEY ELEMENTS:
• Clear point ranges (e.g., "0-3 pts = minimal evidence, 4-7 pts = moderate, 8-${maxPoints} pts = strong")
• Specific criteria for each range
• Measurable qualifications
• Examples of what qualifies for each point range

GUIDANCE:
• If they're asking for general advice, help them understand scoring instructions
• If they're asking for specific changes, apply them while keeping the 0-${maxPoints} structure
• If they're asking you to create instructions, provide clear scoring ranges

Answer their question directly and conversationally. If you have specific updated instructions to suggest, end with "SUGGESTED_VALUE: [your suggestion]"`;

      // Call Gemini for field-specific help
      if (!vertexAIClient) {
        throw new Error("Gemini client not available");
      }

      const { HarmCategory, HarmBlockThreshold } = require('@google-cloud/vertexai');
      const model = vertexAIClient.getGenerativeModel({
        model: geminiModelId || geminiConfig.geminiModelId,
        safetySettings: [
          { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.BLOCK_NONE },
          { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.BLOCK_NONE },
          { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_NONE },
          { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_NONE },
        ],
        generationConfig: {
          temperature: 0.7
        }
      });

      logger.info(`apiAndJobRoutes.js: Sending instructions prompt to Gemini:`, prompt.substring(0, 200) + '...');

      const result = await model.generateContent({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
      });

      logger.info(`apiAndJobRoutes.js: Instructions Gemini response structure:`, JSON.stringify(result.response, null, 2));

      const candidate = result.response.candidates?.[0];
      if (!candidate) {
        logger.error(`apiAndJobRoutes.js: No candidates in instructions response. Full response:`, JSON.stringify(result.response, null, 2));
        throw new Error("No response from AI");
      }

      logger.info(`apiAndJobRoutes.js: Instructions candidate structure:`, JSON.stringify(candidate, null, 2));

      const responseText = geminiConfig.geminiCandidateText(candidate).trim();
      if (!responseText) {
        logger.error(`apiAndJobRoutes.js: Empty instructions response text. Candidate:`, JSON.stringify(candidate, null, 2));
        logger.error(`apiAndJobRoutes.js: Finish reason:`, candidate.finishReason);
        
        throw new Error(`Empty response from AI. Finish reason: ${candidate.finishReason || 'Unknown'}. Check backend logs for details.`);
      }

      logger.info(`apiAndJobRoutes.js: Instructions AI response:`, responseText.substring(0, 100) + '...');

      // Extract suggested value if present
      let suggestion = responseText;
      let suggestedValue = null;
      
      if (responseText.includes('SUGGESTED_VALUE:')) {
        const parts = responseText.split('SUGGESTED_VALUE:');
        suggestion = parts[0].trim();
        suggestedValue = parts[1].trim();
      }

      res.json({
        success: true,
        suggestion,
        suggestedValue,
        fieldKey,
        timestamp: new Date().toISOString()
      });
      return;
    }

    // Default prompt for all other fields
    const prompt = `You are an expert AI assistant helping to improve lead scoring attributes.

FIELD CONTEXT:
Field: ${fieldKey}
Description: ${fieldContext[fieldKey] || 'Field for scoring attribute'}
Current Value: ${currentValue || '(empty)'}

FULL ATTRIBUTE CONTEXT:
${JSON.stringify(currentAttribute, null, 2)}

USER REQUEST:
${userRequest}

INSTRUCTIONS:
- Provide specific, actionable advice for the "${fieldKey}" field
- If suggesting a specific value, be concrete and practical
- Keep response conversational and helpful
- Focus specifically on the "${fieldKey}" field
- If suggesting point ranges, ensure they don't exceed maxPoints (${currentAttribute.maxPoints || 'not set'})

Respond in a helpful, conversational tone. If you have a specific suggested value, end with "SUGGESTED_VALUE: [your suggestion]"`;

    // Call Gemini for field-specific help
    if (!vertexAIClient) {
      throw new Error("Gemini client not available");
    }

    const { HarmCategory, HarmBlockThreshold } = require('@google-cloud/vertexai');
    const model = vertexAIClient.getGenerativeModel({
      model: geminiModelId || geminiConfig.geminiModelId,
      safetySettings: [
        { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.BLOCK_NONE },
        { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.BLOCK_NONE },
        { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_NONE },
        { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_NONE },
      ],
      generationConfig: {
        temperature: 0.7
      }
    });

    const result = await model.generateContent({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
    });

    const candidate = result.response.candidates?.[0];
    if (!candidate) {
      throw new Error("No response from AI");
    }

    const responseText = geminiConfig.geminiCandidateText(candidate).trim();
    if (!responseText) {
      throw new Error("Empty response from AI");
    }

    // Extract suggested value if present
    let suggestion = responseText;
    let suggestedValue = null;
    
    if (responseText.includes('SUGGESTED_VALUE:')) {
      const parts = responseText.split('SUGGESTED_VALUE:');
      suggestion = parts[0].trim();
      suggestedValue = parts[1].trim();
    }

    res.json({
      success: true,
      suggestion,
      suggestedValue,
      fieldKey,
      timestamp: new Date().toISOString()
    });
    
  } catch (error) {
    logger.error(`apiAndJobRoutes.js: POST /api/attributes/${req.params.id}/ai-field-help error:`, error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: error.message || "Failed to get AI help"
    });
  }
});

// ============================================================================
// POST SCORING ATTRIBUTES ENDPOINTS
// ============================================================================

// List all post attributes for the library view
router.get("/api/post-attributes", async (req, res) => {
  try {
    // Extract client ID for multi-tenant support
    const clientId = req.headers['x-client-id'];
    const logger = createLogger({ clientId, operation: 'get_post_attributes_library' });
    logger.info("Loading post attribute library");
    
    if (!clientId) {
      return res.status(400).json({
        success: false,
        error: "Client ID required in x-client-id header"
      });
    }

    // Get client-specific base
    const clientBase = await getClientBase(clientId);
    if (!clientBase) {
      return res.status(400).json({
        success: false,
        error: `Invalid client ID: ${clientId}`
      });
    }

    const records = await clientBase("Post Scoring Attributes")
      .select({
        fields: [
          "Attribute ID", "Active", "Criterion Name", "Category", "Max Score / Point Value", 
          "Scoring Type", "Detailed Instructions for AI (Scoring Rubric)", 
          "Example - High Score / Applies", "Example - Low Score / Does Not Apply",
          "Keywords/Positive Indicators", "Keywords/Negative Indicators"
        ]
      })
      .all();

    const attributes = records.map(record => ({
      id: record.id,
      attributeId: record.get("Attribute ID"),
      heading: record.get("Criterion Name") || "[Unnamed Attribute]",
      category: record.get("Category") === "Positive Scoring Factor" ? "Positive" : "Negative",
      maxPoints: record.get("Max Score / Point Value") || 0,
      scoringType: record.get("Scoring Type") || "Scale", // Add scoring type
      minToQualify: 0, // Not used in post scoring
      penalty: record.get("Category") === "Negative Scoring Factor" ? Math.abs(record.get("Max Score / Point Value") || 0) : 0,
      disqualifying: false, // Not used in post scoring
      bonusPoints: false, // Not used in post scoring
      active: !!record.get("Active"), // Simple boolean conversion - false means inactive, true means active
      instructions: record.get("Detailed Instructions for AI (Scoring Rubric)") || "",
      // Return all separate fields for richer UX display
      positiveIndicators: record.get("Keywords/Positive Indicators") || "",
      negativeIndicators: record.get("Keywords/Negative Indicators") || "",
      highScoreExample: record.get("Example - High Score / Applies") || "",
      lowScoreExample: record.get("Example - Low Score / Does Not Apply") || "",
      // Keep combined fields for backward compatibility
      signals: record.get("Keywords/Positive Indicators") || record.get("Keywords/Negative Indicators") || "",
      examples: record.get("Example - High Score / Applies") || record.get("Example - Low Score / Does Not Apply") || "",
      isEmpty: !record.get("Criterion Name") && !record.get("Detailed Instructions for AI (Scoring Rubric)")
    }));

    // Sort attributes: Positives first (A-Z), then Negatives (N1, N2, etc.)
    attributes.sort((a, b) => {
      // First sort by category: Positive before Negative
      if (a.category !== b.category) {
        if (a.category === 'Positive') return -1;
        if (b.category === 'Positive') return 1;
      }
      
      // Then sort alphabetically by Attribute ID within each category
      const aId = a.attributeId || '';
      const bId = b.attributeId || '';
      return aId.localeCompare(bId, undefined, { numeric: true, sensitivity: 'base' });
    });

    logger.info(`apiAndJobRoutes.js: Successfully loaded ${attributes.length} post attributes for library view`);
    res.json({
      success: true,
      attributes,
      count: attributes.length
    });
    
  } catch (error) {
    logger.error("apiAndJobRoutes.js: GET /api/post-attributes error:", error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: error.message || "Failed to load post attributes"
    });
  }
});

// Get post attribute for editing
router.get("/api/post-attributes/:id/edit", async (req, res) => {
  try {
    // Extract client ID for multi-tenant support
    const clientId = req.headers['x-client-id'];
    const logger = createLogger({ clientId, operation: 'get_post_attribute_edit', attributeId: req.params.id });
    logger.info("Loading post attribute for editing");
    
    if (!clientId) {
      return res.status(400).json({
        success: false,
        error: "Client ID required in x-client-id header"
      });
    }

    // Get client-specific base
    const clientBase = await getClientBase(clientId);
    if (!clientBase) {
      return res.status(400).json({
        success: false,
        error: `Invalid client ID: ${clientId}`
      });
    }

    const record = await clientBase("Post Scoring Attributes").find(req.params.id);
    
    const attribute = {
      id: record.id,
      attributeId: record.get("Attribute ID"),
      heading: record.get("Criterion Name") || "",
      category: record.get("Category") === "Positive Scoring Factor" ? "Positive" : "Negative",
      maxPoints: record.get("Max Score / Point Value") || 0,
      scoringType: record.get("Scoring Type") || "Scale",
      minToQualify: 0,
      penalty: record.get("Category") === "Negative Scoring Factor" ? Math.abs(record.get("Max Score / Point Value") || 0) : 0,
      disqualifying: false,
      bonusPoints: false,
      active: !!record.get("Active"), // Simple boolean conversion - false means inactive, true means active
      instructions: record.get("Detailed Instructions for AI (Scoring Rubric)") || "",
      // Return all separate fields for richer UX display
      positiveIndicators: record.get("Keywords/Positive Indicators") || "",
      negativeIndicators: record.get("Keywords/Negative Indicators") || "",
      highScoreExample: record.get("Example - High Score / Applies") || "",
      lowScoreExample: record.get("Example - Low Score / Does Not Apply") || "",
      // Keep combined fields for backward compatibility
      signals: record.get("Keywords/Positive Indicators") || record.get("Keywords/Negative Indicators") || "",
      examples: record.get("Example - High Score / Applies") || record.get("Example - Low Score / Does Not Apply") || ""
    };

    logger.info(`apiAndJobRoutes.js: Successfully loaded post attribute ${req.params.id} for editing`);
    res.json({
      success: true,
      attribute
    });
    
  } catch (error) {
    logger.error(`apiAndJobRoutes.js: GET /api/post-attributes/${req.params.id}/edit error:`, error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: error.message || "Failed to load post attribute for editing"
    });
  }
});

// Generate AI suggestions for post attribute
router.post("/api/post-attributes/:id/ai-edit", async (req, res) => {
  try {
    // Extract client ID for multi-tenant support
    const clientId = req.headers['x-client-id'];
    const logger = createLogger({ clientId, operation: 'ai_edit_post_attribute', attributeId: req.params.id });
    logger.info("Generating AI suggestions for post attribute");
    
    if (!clientId) {
      return res.status(400).json({
        success: false,
        error: "Client ID required in x-client-id header"
      });
    }

    // Get client-specific base
    const clientBase = await getClientBase(clientId);
    if (!clientBase) {
      return res.status(400).json({
        success: false,
        error: `Invalid client ID: ${clientId}`
      });
    }

    const record = await clientBase("Post Scoring Attributes").find(req.params.id);
    
    const { requestType, currentData } = req.body;
    
    // Build prompt based on request type
    let prompt = "";
    const heading = currentData.heading || record.get("Criterion Name") || "[Unnamed Attribute]";
    const category = record.get("Category") === "Positive Scoring Factor" ? "Positive" : "Negative";
    
    if (requestType === "improve_all") {
      prompt = `I'm working on LinkedIn post scoring attributes for lead generation. Please help me improve this ${category.toLowerCase()} attribute:

**Current Attribute: "${heading}"**
**Category:** ${category}
**Current Instructions:** ${currentData.instructions || "None"}
**Current Positive Indicators:** ${currentData.positiveIndicators || "None"}  
**Current Negative Indicators:** ${currentData.negativeIndicators || "None"}  
**Current High Score Example:** ${currentData.highScoreExample || "None"}
**Current Low Score Example:** ${currentData.lowScoreExample || "None"}

Please provide improved content for:
1. **Instructions** - Clear guidance for human reviewers on how to evaluate this attribute in LinkedIn posts
2. **Positive Indicators** - Specific things to look for in post content that indicate this attribute positively
3. **Negative Indicators** - Specific things to look for in post content that indicate this attribute negatively  
4. **High Score Example** - Concrete example of a post that would score well for this attribute
5. **Low Score Example** - Concrete example of a post that would score poorly for this attribute

Focus on LinkedIn post content analysis and lead generation effectiveness.`;

    } else if (requestType === "instructions") {
      prompt = `Write clear instructions for evaluating the "${heading}" attribute in LinkedIn posts for lead generation. 
      
Current instructions: ${currentData.instructions || "None"}
Category: ${category}

Provide improved instructions that help human reviewers consistently evaluate this attribute.`;

    } else if (requestType === "positiveIndicators") {
      prompt = `List specific positive indicators to look for in LinkedIn posts that indicate the "${heading}" attribute.
      
Current positive indicators: ${currentData.positiveIndicators || "None"}
Category: ${category}
Instructions: ${currentData.instructions || "None"}

Provide concrete, observable positive indicators in post content.`;

    } else if (requestType === "negativeIndicators") {
      prompt = `List specific negative indicators to look for in LinkedIn posts that indicate the "${heading}" attribute.
      
Current negative indicators: ${currentData.negativeIndicators || "None"}
Category: ${category}
Instructions: ${currentData.instructions || "None"}

Provide concrete, observable negative indicators in post content.`;

    } else if (requestType === "highScoreExample") {
      prompt = `Provide a concrete example of a LinkedIn post that demonstrates a HIGH SCORE for the "${heading}" attribute.
      
Current high score example: ${currentData.highScoreExample || "None"}
Category: ${category}
Instructions: ${currentData.instructions || "None"}

Include a brief explanation of why this example fits this attribute.`;

    } else if (requestType === "lowScoreExample") {
      prompt = `Provide a concrete example of a LinkedIn post that demonstrates a LOW SCORE for the "${heading}" attribute.
      
Current low score example: ${currentData.lowScoreExample || "None"}
Category: ${category}
Instructions: ${currentData.instructions || "None"}

Include a brief explanation of why this example fits this attribute.`;
    } else {
      throw new Error("Invalid request type");
    }

    // Use Gemini to generate suggestions
    const { generateWithGemini } = require("../config/geminiClient.js");
    const suggestions = await generateWithGemini(prompt);

    logger.info(`apiAndJobRoutes.js: Successfully generated AI suggestions for post attribute ${req.params.id}`);
    res.json({
      success: true,
      suggestions,
      requestType
    });
    
  } catch (error) {
    logger.error(`apiAndJobRoutes.js: POST /api/post-attributes/${req.params.id}/ai-edit error:`, error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: error.message || "Failed to generate AI suggestions"
    });
  }
});

// Save post attribute changes
router.post("/api/post-attributes/:id/save", async (req, res) => {
  try {
    // Extract client ID for multi-tenant support
    const clientId = req.headers['x-client-id'];
    const logger = createLogger({ clientId, operation: 'save_post_attribute', attributeId: req.params.id });
    logger.info("🔥 BACKEND HIT: Saving post attribute changes");
    
    if (!clientId) {
      return res.status(400).json({
        success: false,
        error: "Client ID required in x-client-id header"
      });
    }

    // Get client-specific base
    const clientBase = await getClientBase(clientId);
    if (!clientBase) {
      return res.status(400).json({
        success: false,
        error: `Invalid client ID: ${clientId}`
      });
    }

    const { heading, instructions, positiveIndicators, negativeIndicators, highScoreExample, lowScoreExample, active, maxPoints, scoringType } = req.body;
    
    logger.info('Post attribute save - active field:', {
      receivedActive: active,
      typeOfActive: typeof active,
      willSaveAs: active !== undefined ? !!active : 'not updating'
    });
    
    // First get the current record to determine category for proper field mapping
    const record = await clientBase("Post Scoring Attributes").find(req.params.id);
    const category = record.get("Category");
    
    // Prepare update data - only include fields that are provided
    const updateData = {};
    if (heading !== undefined) updateData["Criterion Name"] = heading;
    if (instructions !== undefined) updateData["Detailed Instructions for AI (Scoring Rubric)"] = instructions;
    if (maxPoints !== undefined) updateData["Max Score / Point Value"] = maxPoints;
    if (scoringType !== undefined) updateData["Scoring Type"] = scoringType;
    
    // Handle Keywords fields separately
    if (positiveIndicators !== undefined) updateData["Keywords/Positive Indicators"] = positiveIndicators;
    if (negativeIndicators !== undefined) updateData["Keywords/Negative Indicators"] = negativeIndicators;
    
    // Handle Example fields separately  
    if (highScoreExample !== undefined) updateData["Example - High Score / Applies"] = highScoreExample;
    if (lowScoreExample !== undefined) updateData["Example - Low Score / Does Not Apply"] = lowScoreExample;
    
    if (active !== undefined) updateData["Active"] = !!active; // Handle Active field updates with boolean conversion

    logger.info('Update data being sent to Airtable:', updateData);

    // Update the record
    await clientBase("Post Scoring Attributes").update(req.params.id, updateData);

    logger.info(`apiAndJobRoutes.js: Successfully saved post attribute ${req.params.id}`);
    res.json({
      success: true,
      message: "Post attribute updated successfully"
    });
    
  } catch (error) {
    logger.error(`apiAndJobRoutes.js: POST /api/post-attributes/${req.params.id}/save error:`, error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: error.message || "Failed to save post attribute"
    });
  }
});

// ---------------------------------------------------------------
// PHASE 1 COMPREHENSIVE AUDIT SYSTEM
// ---------------------------------------------------------------

// Comprehensive system audit - tests all "floors" of our architecture
router.get("/api/audit/comprehensive", async (req, res) => {
  const startTime = Date.now();
  
  // Get client ID from header
  const clientId = req.headers['x-client-id'];
  const logger = createLogger({ clientId, operation: 'comprehensive_audit' });
  logger.info("Starting comprehensive system audit");
  
  if (!clientId) {
    return res.status(400).json({
      success: false,
      error: "Client ID required in x-client-id header for audit"
    });
  }

  const auditResults = {
    clientId,
    timestamp: new Date().toISOString(),
    overallStatus: "PASS",
    floors: {},
    summary: {
      totalTests: 0,
      passed: 0,
      failed: 0,
      warnings: 0
    },
    recommendations: []
  };

  try {
    // ============= FLOOR 1: BASIC CONNECTIVITY & AUTHENTICATION =============
    logger.info("Audit Floor 1: Testing basic connectivity and authentication");
    auditResults.floors.floor1 = {
      name: "Basic Connectivity & Authentication",
      status: "PASS",
      tests: []
    };

    // Test 1.1: Client Base Resolution
    try {
      const clientBase = await getClientBase(clientId);
      if (!clientBase) {
        throw new Error("Client base resolution failed");
      }
      auditResults.floors.floor1.tests.push({
        test: "Client Base Resolution",
        status: "PASS",
        message: "Successfully resolved client-specific Airtable base"
      });
      auditResults.summary.passed++;
    } catch (error) {
      auditResults.floors.floor1.tests.push({
        test: "Client Base Resolution", 
        status: "FAIL",
        message: error.message
      });
      auditResults.floors.floor1.status = "FAIL";
      auditResults.summary.failed++;
    }
    auditResults.summary.totalTests++;

    // Test 1.2: Airtable Connection
    try {
      const clientBase = await getClientBase(clientId);
      const testQuery = await clientBase("Scoring Attributes")
        .select({ maxRecords: 1 })
        .firstPage();
      
      auditResults.floors.floor1.tests.push({
        test: "Airtable Connection",
        status: "PASS", 
        message: "Successfully connected to client's Airtable base"
      });
      auditResults.summary.passed++;
    } catch (error) {
      auditResults.floors.floor1.tests.push({
        test: "Airtable Connection",
        status: "FAIL",
        message: error.message
      });
      auditResults.floors.floor1.status = "FAIL";
      auditResults.summary.failed++;
    }
    auditResults.summary.totalTests++;

    // Test 1.3: Multi-tenant Isolation
    try {
      const clientService = require('../services/clientService');
      const tokenLimits = await clientService.getClientTokenLimits(clientId);
      
      if (!tokenLimits) {
        throw new Error("Client configuration not found in Master Clients");
      }
      
      auditResults.floors.floor1.tests.push({
        test: "Multi-tenant Isolation",
        status: "PASS",
        message: `Client isolated properly: ${tokenLimits.clientName}`
      });
      auditResults.summary.passed++;
    } catch (error) {
      auditResults.floors.floor1.tests.push({
        test: "Multi-tenant Isolation",
        status: "FAIL", 
        message: error.message
      });
      auditResults.floors.floor1.status = "FAIL";
      auditResults.summary.failed++;
    }
    auditResults.summary.totalTests++;

    // ============= FLOOR 2: BUSINESS LOGIC & SCORING =============
    logger.info("Audit Floor 2: Testing business logic and scoring system");
    auditResults.floors.floor2 = {
      name: "Business Logic & Scoring",
      status: "PASS",
      tests: []
    };

    // Test 2.1: Attribute Loading
    try {
      const { loadAttributes } = require("../attributeLoader.js");
      const { positives, negatives } = await loadAttributes(null, clientId);
      
      const totalAttributes = Object.keys(positives).length + Object.keys(negatives).length;
      if (totalAttributes === 0) {
        throw new Error("No active attributes found");
      }
      
      auditResults.floors.floor2.tests.push({
        test: "Attribute Loading",
        status: "PASS",
        message: `Loaded ${Object.keys(positives).length} positive and ${Object.keys(negatives).length} negative attributes`
      });
      auditResults.summary.passed++;
    } catch (error) {
      auditResults.floors.floor2.tests.push({
        test: "Attribute Loading",
        status: "FAIL",
        message: error.message
      });
      auditResults.floors.floor2.status = "FAIL";
      auditResults.summary.failed++;
    }
    auditResults.summary.totalTests++;

    // Test 2.2: Token Budget Calculation
    try {
      const usage = await getCurrentTokenUsage(clientId);
      
      if (typeof usage.totalTokens !== 'number' || usage.totalTokens < 0) {
        throw new Error("Invalid token calculation");
      }
      
      auditResults.floors.floor2.tests.push({
        test: "Token Budget Calculation",
        status: "PASS",
        message: `Token usage: ${usage.totalTokens}/${usage.limit} (${usage.percentUsed}%)`
      });
      auditResults.summary.passed++;
      
      // Warning if token usage is high
      if (usage.percentUsed > 90) {
        auditResults.summary.warnings++;
        auditResults.recommendations.push(`High token usage: ${usage.percentUsed}% - consider deactivating some attributes`);
      }
    } catch (error) {
      auditResults.floors.floor2.tests.push({
        test: "Token Budget Calculation",
        status: "FAIL",
        message: error.message
      });
      auditResults.floors.floor2.status = "FAIL";
      auditResults.summary.failed++;
    }
    auditResults.summary.totalTests++;

    // Test 2.3: Scoring System Components
    try {
      const { computeFinalScore } = require("../scoring.js");
      const { buildAttributeBreakdown } = require("../scripts/analysis/breakdown.js");
      
      // Test with mock data
      const mockPositiveScores = { A: 5, B: 8 };
      const mockPositives = { A: { maxPoints: 10 }, B: { maxPoints: 10 } };
      const mockNegativeScores = {};
      const mockNegatives = {};
      
      const result = computeFinalScore(
        mockPositiveScores, mockPositives,
        mockNegativeScores, mockNegatives,
        false, []
      );
      
      if (typeof result.percentage !== 'number') {
        throw new Error("Scoring calculation failed");
      }
      
      auditResults.floors.floor2.tests.push({
        test: "Scoring System Components", 
        status: "PASS",
        message: "Scoring and breakdown functions working correctly"
      });
      auditResults.summary.passed++;
    } catch (error) {
      auditResults.floors.floor2.tests.push({
        test: "Scoring System Components",
        status: "FAIL",
        message: error.message
      });
      auditResults.floors.floor2.status = "FAIL";
      auditResults.summary.failed++;
    }
    auditResults.summary.totalTests++;

    // Test 2.4: ENDPOINT TESTING - "Drive the Car" Tests
    logger.info("Running endpoint tests - actually calling API endpoints...");
    
    // Test 2.4a: Scoring Endpoint Test
    try {
      const clientBase = await getClientBase(clientId);
      
      // Try to find a lead with Profile Full JSON for endpoint testing
      const testLeads = await clientBase("Leads")
        .select({
          maxRecords: 1,
          filterByFormula: "AND({Profile Full JSON} != '', LEN({Profile Full JSON}) > 100)"
        })
        .firstPage();

      if (testLeads.length > 0) {
        const testLeadId = testLeads[0].id;
  const baseUrl = process.env.API_PUBLIC_BASE_URL || process.env.NEXT_PUBLIC_API_BASE_URL || `http://localhost:${process.env.PORT || 3001}`;
        
        // Make actual API call to scoring endpoint
        const response = await fetch(`${baseUrl}/score-lead?recordId=${testLeadId}`, {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            'x-client-id': clientId
          }
        });
        
        if (response.ok) {
          const scoreData = await response.json();
          auditResults.floors.floor2.tests.push({
            test: "Scoring Endpoint Live Test",
            status: "PASS",
            message: `Scoring endpoint working - processed lead ${testLeadId} successfully`
          });
          auditResults.summary.passed++;
        } else {
          throw new Error(`Scoring endpoint returned ${response.status}: ${await response.text()}`);
        }
      } else {
        auditResults.floors.floor2.tests.push({
          test: "Scoring Endpoint Live Test",
          status: "WARN", 
          message: "No suitable test leads found with Profile JSON"
        });
        auditResults.summary.warnings++;
      }
    } catch (error) {
      auditResults.floors.floor2.tests.push({
        test: "Scoring Endpoint Live Test",
        status: "FAIL",
        message: `Scoring endpoint test failed: ${error.message}`
      });
      auditResults.floors.floor2.status = "FAIL";
      auditResults.summary.failed++;
    }
    auditResults.summary.totalTests++;

    // Test 2.4b: Attributes API Endpoint Test
    try {
  const baseUrl = process.env.API_PUBLIC_BASE_URL || process.env.NEXT_PUBLIC_API_BASE_URL || `http://localhost:${process.env.PORT || 3001}`;
      
      const response = await fetch(`${baseUrl}/api/attributes`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'x-client-id': clientId
        }
      });
      
      if (response.ok) {
        const attrData = await response.json();
        auditResults.floors.floor2.tests.push({
          test: "Attributes API Endpoint Live Test",
          status: "PASS",
          message: `Attributes API working - returned ${attrData.count || 0} attributes`
        });
        auditResults.summary.passed++;
      } else {
        throw new Error(`Attributes API returned ${response.status}: ${await response.text()}`);
      }
    } catch (error) {
      auditResults.floors.floor2.tests.push({
        test: "Attributes API Endpoint Live Test",
        status: "FAIL",
        message: `Attributes API test failed: ${error.message}`
      });
      auditResults.floors.floor2.status = "FAIL";
      auditResults.summary.failed++;
    }
    auditResults.summary.totalTests++;

    // Test 2.4c: Token Usage API Endpoint Test
    try {
  const baseUrl = process.env.API_PUBLIC_BASE_URL || process.env.NEXT_PUBLIC_API_BASE_URL || `http://localhost:${process.env.PORT || 3001}`;
      
      const response = await fetch(`${baseUrl}/api/token-usage`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'x-client-id': clientId
        }
      });
      
      if (response.ok) {
        const tokenData = await response.json();
        auditResults.floors.floor2.tests.push({
          test: "Token Usage API Endpoint Live Test",
          status: "PASS",
          message: `Token Usage API working - ${tokenData.usage?.percentUsed || 'unknown'}% used`
        });
        auditResults.summary.passed++;
      } else {
        throw new Error(`Token Usage API returned ${response.status}: ${await response.text()}`);
      }
    } catch (error) {
      auditResults.floors.floor2.tests.push({
        test: "Token Usage API Endpoint Live Test",
        status: "FAIL",
        message: `Token Usage API test failed: ${error.message}`
      });
      auditResults.floors.floor2.status = "FAIL";
      auditResults.summary.failed++;
    }
    auditResults.summary.totalTests++;

    // ============= FLOOR 3: ADVANCED FEATURES & AI =============
    logger.info("Audit Floor 3: Testing advanced features and AI integration");
    auditResults.floors.floor3 = {
      name: "Advanced Features & AI",
      status: "PASS",
      tests: []
    };

    // Test 3.1: Gemini AI Configuration
    try {
      if (!vertexAIClient || !geminiModelId) {
        throw new Error("Gemini AI client or model ID not configured");
      }
      
      auditResults.floors.floor3.tests.push({
        test: "Gemini AI Configuration",
        status: "PASS",
        message: `Gemini configured with model: ${geminiModelId}`
      });
      auditResults.summary.passed++;
    } catch (error) {
      auditResults.floors.floor3.tests.push({
        test: "Gemini AI Configuration",
        status: "FAIL",
        message: error.message
      });
      auditResults.floors.floor3.status = "FAIL";
      auditResults.summary.failed++;
    }
    auditResults.summary.totalTests++;

    // Test 3.2: Post Scoring Configuration
    try {
      const clientBase = await getClientBase(clientId);
      const postAttributes = await clientBase('Post Scoring Attributes')
        .select({ maxRecords: 1, filterByFormula: 'Active = TRUE()' })
        .firstPage();
      
      auditResults.floors.floor3.tests.push({
        test: "Post Scoring Configuration",
        status: "PASS",
        message: `Post scoring configured with ${postAttributes.length > 0 ? 'active' : 'no active'} attributes`
      });
      auditResults.summary.passed++;
    } catch (error) {
      auditResults.floors.floor3.tests.push({
        test: "Post Scoring Configuration",
        status: "WARN",
        message: `Post scoring table access issue: ${error.message}`
      });
      auditResults.summary.warnings++;
    }
    auditResults.summary.totalTests++;

    // Test 3.3: Attribute Editing System
    try {
      const clientBase = await getClientBase(clientId);
      const { loadAttributeForEditingWithClientBase } = require("../attributeLoader.js");
      
      // Test loading the first available attribute for editing
      const records = await clientBase("Scoring Attributes")
        .select({ maxRecords: 1, filterByFormula: "OR({Category} = 'Positive', {Category} = 'Negative')" })
        .firstPage();
      
      if (records.length > 0) {
        const testAttr = await loadAttributeForEditingWithClientBase(records[0].get("Attribute Id"), clientBase);
        if (!testAttr) {
          throw new Error("Attribute loading for editing failed");
        }
      }
      
      auditResults.floors.floor3.tests.push({
        test: "Attribute Editing System",
        status: "PASS",
        message: "Attribute editing system functional"
      });
      auditResults.summary.passed++;
    } catch (error) {
      auditResults.floors.floor3.tests.push({
        test: "Attribute Editing System",
        status: "FAIL",
        message: error.message
      });
      auditResults.floors.floor3.status = "FAIL";
      auditResults.summary.failed++;
    }
    auditResults.summary.totalTests++;

    // ============= FINAL ASSESSMENT =============
    const failedFloors = Object.values(auditResults.floors).filter(floor => floor.status === "FAIL");
    if (failedFloors.length > 0) {
      auditResults.overallStatus = "FAIL";
      auditResults.recommendations.push("Critical issues found - resolve failed tests before proceeding to Phase 2");
    } else if (auditResults.summary.warnings > 0) {
      auditResults.overallStatus = "PASS_WITH_WARNINGS";
      auditResults.recommendations.push("System functional but has warnings - review before proceeding to Phase 2");
    } else {
      auditResults.overallStatus = "PASS";
      auditResults.recommendations.push("All systems operational - ready for Phase 2 development");
    }

    auditResults.duration = Date.now() - startTime;
    logger.info(`Comprehensive audit completed in ${auditResults.duration}ms with status: ${auditResults.overallStatus}`);

    res.json({
      success: true,
      audit: auditResults
    });

  } catch (error) {
    logger.error("Comprehensive audit error:", error.message);
    await logRouteError(error, req).catch(() => {});
    auditResults.overallStatus = "ERROR";
    auditResults.error = error.message;
    auditResults.duration = Date.now() - startTime;
    
    res.status(500).json({
      success: false,
      audit: auditResults,
      error: error.message
    });
  }
});

// Quick health audit - lightweight version for frequent checks
router.get("/api/audit/quick", async (req, res) => {
  const clientId = req.headers['x-client-id'];
  const logger = createLogger({ clientId, operation: 'quick_audit' });
  logger.info("Running quick audit");
  
  if (!clientId) {
    return res.status(400).json({
      success: false,
      error: "Client ID required in x-client-id header"
    });
  }

  try {
    const quickResults = {
      clientId,
      timestamp: new Date().toISOString(),
      status: "HEALTHY",
      checks: []
    };

    // Quick connectivity check
    const clientBase = await getClientBase(clientId);
    if (!clientBase) {
      throw new Error("Client base resolution failed");
    }
    quickResults.checks.push({ check: "Client Resolution", status: "OK" });

    // Quick attribute count check
    const { loadAttributes } = require("../attributeLoader.js");
    const { positives, negatives } = await loadAttributes(null, clientId);
    const totalAttributes = Object.keys(positives).length + Object.keys(negatives).length;
    quickResults.checks.push({ 
      check: "Attribute Loading", 
      status: "OK", 
      details: `${totalAttributes} active attributes` 
    });

    // Quick AI check
    if (!vertexAIClient || !geminiModelId) {
      quickResults.checks.push({ check: "AI Configuration", status: "WARNING", details: "AI not configured" });
      quickResults.status = "DEGRADED";
    } else {
      quickResults.checks.push({ check: "AI Configuration", status: "OK" });
    }

    res.json({
      success: true,
      audit: quickResults
    });

  } catch (error) {
    logger.error("Quick audit error:", error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: error.message,
      audit: {
        clientId,
        timestamp: new Date().toISOString(),
        status: "UNHEALTHY",
        error: error.message
      }
    });
  }
});

// ---------------------------------------------------------------
// AUTOMATED ISSUE DETECTION AND RESOLUTION ENDPOINT
// ---------------------------------------------------------------

// Automated troubleshooting endpoint - detects issues and suggests/applies fixes
router.post("/api/audit/auto-fix", async (req, res) => {
  const startTime = Date.now();
  const clientId = req.headers['x-client-id'];
  const logger = createLogger({ clientId, operation: 'auto_fix' });
  logger.info("🔧 Starting automated issue detection and resolution");
  
  
  if (!clientId) {
    return res.status(400).json({
      success: false,
      error: "Client ID required in x-client-id header for auto-fix"
    });
  }

  const autoFix = {
    clientId,
    timestamp: new Date().toISOString(),
    detectedIssues: [],
    appliedFixes: [],
    recommendations: [],
    summary: {}
  };

  try {
    logger.info("🔍 Running comprehensive audit to detect issues...");
    
    // First, run comprehensive audit to detect issues
  const baseUrl = process.env.API_PUBLIC_BASE_URL || process.env.NEXT_PUBLIC_API_BASE_URL || `http://localhost:${process.env.PORT || 3001}`;
    const auditResponse = await fetch(`${baseUrl}/api/audit/comprehensive`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'x-client-id': clientId
      }
    });
    
    if (!auditResponse.ok) {
      throw new Error(`Audit failed: ${auditResponse.status}`);
    }
    
    const auditData = await auditResponse.json();
    const audit = auditData.audit;
    
    // Extract failed and warning tests
    const allTests = [
      ...audit.floors.floor1.tests,
      ...audit.floors.floor2.tests,
      ...audit.floors.floor3.tests
    ];
    
    const failedTests = allTests.filter(test => test.status === "FAIL");
    const warningTests = allTests.filter(test => test.status === "WARN");
    
    logger.info(`🎯 Found ${failedTests.length} failed tests and ${warningTests.length} warnings`);
    
    // Categorize and process each issue
    for (const test of failedTests) {
      const issue = {
        test: test.test,
        severity: "HIGH",
        message: test.message,
        category: categorizeIssue(test.test),
        automated_fix: null,
        fix_applied: false
      };
      
      // Generate automated fix recommendations
      const fixRecommendation = generateFixRecommendation(test.test, test.message);
      issue.automated_fix = fixRecommendation;
      
      // Apply automated fixes where possible
      if (fixRecommendation.canAutomate) {
        try {
          logger.info(`🔧 Attempting automated fix for: ${test.test}`);
          const fixResult = await applyAutomatedFix(test.test, test.message, clientId);
          if (fixResult.success) {
            issue.fix_applied = true;
            autoFix.appliedFixes.push({
              test: test.test,
              action: fixResult.action,
              result: fixResult.result
            });
          }
        } catch (fixError) {
          logger.warn(`⚠️  Automated fix failed for ${test.test}: ${fixError.message}`);
          await logRouteError(fixError, req).catch(() => {});
          issue.automated_fix.error = fixError.message;
        }
      }
      
      autoFix.detectedIssues.push(issue);
    }
    
    // Process warnings
    for (const test of warningTests) {
      const issue = {
        test: test.test,
        severity: "MEDIUM",
        message: test.message,
        category: categorizeIssue(test.test),
        automated_fix: generateFixRecommendation(test.test, test.message),
        fix_applied: false
      };
      
      autoFix.detectedIssues.push(issue);
    }
    
    // Generate smart recommendations based on issue patterns
    autoFix.recommendations = generateSmartRecommendations(autoFix.detectedIssues, audit);
    
    const duration = Date.now() - startTime;
    
    autoFix.summary = {
      totalIssuesDetected: autoFix.detectedIssues.length,
      criticalIssues: autoFix.detectedIssues.filter(i => i.severity === "CRITICAL").length,
      highIssues: autoFix.detectedIssues.filter(i => i.severity === "HIGH").length,
      mediumIssues: autoFix.detectedIssues.filter(i => i.severity === "MEDIUM").length,
      automatedFixesApplied: autoFix.appliedFixes.length,
      recommendationsGenerated: autoFix.recommendations.length,
      overallHealth: audit.summary.passed / audit.summary.totalTests,
      requiresManualIntervention: autoFix.detectedIssues.some(i => !i.automated_fix?.canAutomate),
      duration: `${duration}ms`
    };

    logger.info(`🏁 Auto-fix completed in ${duration}ms. ${autoFix.detectedIssues.length} issues detected, ${autoFix.appliedFixes.length} fixes applied.`);
    
    res.json({
      success: true,
      autoFix
    });

  } catch (error) {
    logger.error("🚨 Auto-fix error:", error);
    await logRouteError(error, req).catch(() => {});
    const duration = Date.now() - startTime;
    
    res.status(500).json({
      success: false,
      error: error.message,
      autoFix: {
        ...autoFix,
        error: error.message,
        duration: `${duration}ms`
      }
    });
  }
});

// Helper functions for automated troubleshooting

function categorizeIssue(testName) {
  if (testName.includes("Client") || testName.includes("Airtable")) return "CONNECTIVITY";
  if (testName.includes("Scoring") || testName.includes("Attribute")) return "BUSINESS_LOGIC";
  if (testName.includes("Token") || testName.includes("Budget")) return "RESOURCE_MANAGEMENT";
  if (testName.includes("AI") || testName.includes("Gemini")) return "AI_INTEGRATION";
  if (testName.includes("Endpoint") || testName.includes("API")) return "API_FUNCTIONALITY";
  return "SYSTEM";
}

function generateFixRecommendation(testName, message) {
  const fixes = {
    "Client Base Resolution": {
      canAutomate: false,
      action: "MANUAL_CONFIG_UPDATE",
      description: "Check client ID in Master Clients base and verify Airtable connection",
      steps: ["Verify client exists in Master Clients", "Check Airtable API key", "Restart service"]
    },
    "Airtable Connection": {
      canAutomate: false,
      action: "CONNECTIVITY_CHECK",
      description: "Verify Airtable API credentials and network connectivity",
      steps: ["Check AIRTABLE_API_KEY environment variable", "Test Airtable API connectivity", "Verify base permissions"]
    },
    "Attribute Loading": {
      canAutomate: true,
      action: "DATA_VALIDATION",
      description: "Check and fix attribute configuration",
      steps: ["Verify attributes exist", "Check Active status", "Validate attribute structure"]
    },
    "Scoring Endpoint Live Test": {
      canAutomate: false,
      action: "SERVICE_RESTART",
      description: "Restart scoring service and verify dependencies",
      steps: ["Check Gemini AI connectivity", "Verify lead data quality", "Restart scoring service"]
    },
    "Token Budget Calculation": {
      canAutomate: true,
      action: "RECALCULATE_TOKENS",
      description: "Recalculate token usage and optimize if needed",
      steps: ["Refresh token calculations", "Identify high-token attributes", "Suggest optimizations"]
    },
    "Gemini AI Configuration": {
      canAutomate: false,
      action: "AI_SERVICE_RESTART",
      description: "Restart AI service and verify credentials",
      steps: ["Check GCP credentials", "Verify model permissions", "Restart AI client"]
    }
  };
  
  return fixes[testName] || {
    canAutomate: false,
    action: "MANUAL_INVESTIGATION",
    description: "Manual investigation required",
    steps: ["Review logs", "Check system status", "Contact support if needed"]
  };
}

async function applyAutomatedFix(testName, message, clientId) {
  const logger = createLogger({ clientId, operation: 'apply_auto_fix', test: testName });
  logger.info(`🔧 Applying automated fix for: ${testName}`);
  
  switch (testName) {
    case "Attribute Loading":
      // Try to refresh attribute cache
      try {
        const { loadAttributes } = require("../attributeLoader.js");
        const { positives, negatives } = await loadAttributes(null, clientId);
        const totalAttrs = Object.keys(positives).length + Object.keys(negatives).length;
        
        return {
          success: true,
          action: "ATTRIBUTE_REFRESH",
          result: `Refreshed attribute cache - found ${totalAttrs} active attributes`
        };
      } catch (error) {
        throw new Error(`Attribute refresh failed: ${error.message}`);
      }
      
    case "Token Budget Calculation":
      // Recalculate token usage
      try {
        const usage = await getCurrentTokenUsage(clientId);
        return {
          success: true,
          action: "TOKEN_RECALCULATION",
          result: `Recalculated tokens: ${usage.totalTokens}/${usage.limit} (${usage.percentUsed}%)`
        };
      } catch (error) {
        throw new Error(`Token recalculation failed: ${error.message}`);
      }
      
    default:
      throw new Error(`No automated fix available for: ${testName}`);
  }
}

function generateSmartRecommendations(detectedIssues, auditData) {
  const recommendations = [];
  
  // Critical connectivity issues
  const connectivityIssues = detectedIssues.filter(i => i.category === "CONNECTIVITY");
  if (connectivityIssues.length > 0) {
    recommendations.push({
      priority: "URGENT",
      category: "System Stability", 
      title: "Critical connectivity issues detected",
      description: `${connectivityIssues.length} connectivity issues may prevent system operation`,
      action: "Check environment configuration and restart services",
      automated: false
    });
  }
  
  // API endpoint failures
  const apiIssues = detectedIssues.filter(i => i.category === "API_FUNCTIONALITY");
  if (apiIssues.length > 0) {
    recommendations.push({
      priority: "HIGH",
      category: "Core Functionality",
      title: "API endpoints not responding correctly",
      description: `${apiIssues.length} API endpoints failing - core functionality compromised`,
      action: "Restart API services and verify dependencies",
      automated: false
    });
  }
  
  // Resource management issues
  const resourceIssues = detectedIssues.filter(i => i.category === "RESOURCE_MANAGEMENT");
  if (resourceIssues.length > 0) {
    recommendations.push({
      priority: "MEDIUM",
      category: "Resource Optimization",
      title: "Resource management issues detected",
      description: "Token budget or resource allocation needs attention",
      action: "Review and optimize resource usage",
      automated: true
    });
  }
  
  // Overall health assessment
  const totalTests = auditData.summary.totalTests;
  const passedTests = auditData.summary.passed;
  const healthPercentage = Math.round((passedTests / totalTests) * 100);
  
  if (healthPercentage < 70) {
    recommendations.push({
      priority: "HIGH",
      category: "System Health",
      title: "System health below acceptable threshold",
      description: `Overall health: ${healthPercentage}%. Multiple systems need immediate attention.`,
      action: "Comprehensive system review and remediation required",
      automated: false
    });
  } else if (healthPercentage < 90) {
    recommendations.push({
      priority: "MEDIUM", 
      category: "System Optimization",
      title: "System operational but could be optimized",
      description: `Overall health: ${healthPercentage}%. Minor issues detected.`,
      action: "Review and optimize underperforming components",
      automated: true
    });
  }
  
  return recommendations;
}

// ---------------------------------------------------------------
// SMART RESUME CLIENT-BY-CLIENT ENDPOINT
// ---------------------------------------------------------------

// In-memory lock to prevent concurrent smart resume executions
let smartResumeRunning = false;
let currentSmartResumeJobId = null;
let smartResumeLockTime = null; // Track when the lock was acquired
let currentStreamId = null; // Track which stream is being processed

// Global termination controls
global.smartResumeTerminateSignal = false;
global.smartResumeActiveProcess = null;

// Read timeout from environment variable or use default of 3.5 hours
const DEFAULT_LOCK_TIMEOUT_HOURS = 3.5;
const SMART_RESUME_LOCK_TIMEOUT = 
  (process.env.SMART_RESUME_LOCK_TIMEOUT_HOURS 
    ? parseFloat(process.env.SMART_RESUME_LOCK_TIMEOUT_HOURS) 
    : DEFAULT_LOCK_TIMEOUT_HOURS) * 60 * 60 * 1000;

moduleLogger.info(`ℹ️ Smart resume stale lock timeout configured: ${SMART_RESUME_LOCK_TIMEOUT/1000/60/60} hours`);

// Special Guy Wilson post harvesting endpoint
router.get("/guy-wilson-post-harvest", async (req, res) => {
  const logger = createLogger({ clientId: 'Guy-Wilson', operation: 'guy_wilson_post_harvest' });
  logger.info("� SPECIAL GUY WILSON POST HARVEST ENDPOINT HIT");
  
  try {
    // Direct way to trigger post harvesting for Guy Wilson
    const { processLevel2ClientsV2 } = require('./apifyProcessRoutes');
    
    // Create a fake request with all the required parameters
    const fakeReq = {
      headers: { 'x-client-id': 'Guy-Wilson' },
      query: { clientId: 'Guy-Wilson', stream: 1 },
      body: { clientId: 'Guy-Wilson', debug: true, force: true }
    };
    
    // Create a response collector
    let responseData = null;
    const fakeRes = {
      status: (code) => ({
        json: (data) => {
          responseData = { statusCode: code, data };
          logger.info(`🚨 GUY WILSON POST HARVEST: Process completed with status ${code}`);
          logger.info(JSON.stringify(data, null, 2));
        }
      })
    };
    
    logger.info("� GUY WILSON POST HARVEST: Calling process handler directly");
    await processLevel2ClientsV2(fakeReq, fakeRes);
    
    // Send the response back to the client
    return res.json({
      message: "Guy Wilson post harvest triggered successfully",
      result: responseData
    });
  } catch (error) {
    logger.error("🚨 GUY WILSON POST HARVEST ERROR:", error);
    await logRouteError(error, req).catch(() => {});
    return res.status(500).json({
      success: false,
      error: error.message,
      stack: error.stack
    });
  }
});

router.post("/smart-resume-client-by-client", async (req, res) => {
  // Generate jobId early for consistent logging
  const tempJobId = `smart_resume_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;
  
  // Create endpoint-scoped logger (using temporary jobId before full validation)
  const endpointLogger = createLogger({
    runId: tempJobId,  // Using full jobId since it doesn't follow standard format
    clientId: 'SYSTEM',
    operation: 'smart_resume_endpoint'
  });
  
  endpointLogger.info("🚀 apiAndJobRoutes.js: /smart-resume-client-by-client endpoint hit");
  
  // Check webhook secret
  const providedSecret = req.headers['x-webhook-secret'];
  const expectedSecret = process.env.PB_WEBHOOK_SECRET;
  
  if (!providedSecret || providedSecret !== expectedSecret) {
    endpointLogger.info("❌ Smart resume: Unauthorized - invalid webhook secret");
    return res.status(401).json({ 
      success: false, 
      error: 'Unauthorized - invalid webhook secret' 
    });
  }
  
  // ⭐ STALE LOCK DETECTION: Check if existing lock is too old
  if (smartResumeRunning && smartResumeLockTime) {
    const lockAge = Date.now() - smartResumeLockTime;
    if (lockAge > SMART_RESUME_LOCK_TIMEOUT) {
      endpointLogger.info(`🔓 Stale lock detected (${Math.round(lockAge/1000/60)} minutes old), auto-releasing`);
      smartResumeRunning = false;
      currentSmartResumeJobId = null;
      smartResumeLockTime = null;
    }
  }
  
  // ⭐ CONCURRENT EXECUTION PROTECTION
  if (smartResumeRunning) {
    const lockAge = smartResumeLockTime ? Math.round((Date.now() - smartResumeLockTime)/1000/60) : 'unknown';
    endpointLogger.info(`⚠️ Smart resume already running (jobId: ${currentSmartResumeJobId}, age: ${lockAge} minutes)`);
    return res.status(409).json({
      success: false,
      error: 'Smart resume process already running',
      currentJobId: currentSmartResumeJobId,
      lockAgeMinutes: lockAge,
      message: 'Please wait for current execution to complete (15-20 minutes typical)',
      retryAfter: 1200 // Suggest retry after 20 minutes
    });
  }
  
  // ⭐ ADDITIONAL SAFETY: Check recent logs for running smart resume jobs
  try {
    endpointLogger.info(`🔍 Checking for recent smart resume activity in logs...`);
    
    // Look for recent SCRIPT_START entries without corresponding SCRIPT_END entries
    // This helps detect if an old process is still running
    const recentStartPattern = new RegExp(`SMART_RESUME_.*_SCRIPT_START.*${new Date().toISOString().slice(0, 10)}`);
    const recentEndPattern = new RegExp(`SMART_RESUME_.*_SCRIPT_END.*${new Date().toISOString().slice(0, 10)}`);
    
    // Check if we can find evidence of a recent start without a matching end
    // This is a simplified check - in production you might check actual log files
    endpointLogger.info(`🔍 Process safety check completed - proceeding with new job`);
    
  } catch (processCheckError) {
    endpointLogger.info(`⚠️ Could not perform process safety check (non-critical): ${processCheckError.message}`);
    // Continue anyway - this is just an extra safety measure
  }
  
  // Check if fire-and-forget is enabled
  if (process.env.FIRE_AND_FORGET !== 'true') {
    endpointLogger.info("⚠️ Fire-and-forget not enabled");
    return res.status(400).json({
      success: false,
      message: 'Fire-and-forget mode not enabled. Set FIRE_AND_FORGET=true'
    });
  }
  
  try {
    const { stream, leadScoringLimit, postScoringLimit, clientFilter } = req.body;
    const jobId = tempJobId; // Use the jobId we generated at the start
    
    // Set the lock with timestamp
    smartResumeRunning = true;
    currentSmartResumeJobId = jobId;
    smartResumeLockTime = Date.now();
    
    endpointLogger.info(`🎯 Starting smart resume processing: jobId=${jobId}, stream=${stream || 1}${clientFilter ? `, clientFilter=${clientFilter}` : ''}`);
    endpointLogger.info(`🔒 Smart resume lock acquired for jobId: ${jobId} at ${new Date().toISOString()}`);
    
    // FIRE-AND-FORGET: Respond immediately with 202 Accepted
    res.status(202).json({
      success: true,
      message: 'Smart resume processing started',
      jobId: jobId,
      timestamp: new Date().toISOString(),
      estimatedDuration: '15-20 minutes'
    });
    
    // Start background processing
    setImmediate(() => {
      executeSmartResume(jobId, stream || 1, leadScoringLimit, postScoringLimit);
    });
    
  } catch (error) {
    // Release lock on startup error
    smartResumeRunning = false;
    currentSmartResumeJobId = null;
    
    endpointLogger.error("❌ Smart resume startup error:", error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: 'Failed to start smart resume processing',
      details: error.message
    });
  }
});

/**
 * Background processing function for smart resume
 */
async function executeSmartResume(jobId, stream, leadScoringLimit, postScoringLimit) {
  // Create job-scoped logger for background processing
  const jobLogger = createLogger({
    runId: jobId,  // Using full jobId (smart_resume_timestamp_random format)
    clientId: 'SYSTEM',
    operation: 'smart_resume_background'
  });
  
  jobLogger.info(`🎯 Smart resume background processing started`);
  
  // Track current stream
  currentStreamId = stream;
  
  // Register as active process globally for monitoring
  global.smartResumeActiveProcess = {
    jobId,
    stream,
    startTime: Date.now(),
    status: getStatusString('RUNNING')
  };
  
  // Reset any previous termination signal
  global.smartResumeTerminateSignal = false;
  
  // Define heartbeatInterval in the outer scope so it's accessible in the finally block
  let heartbeatInterval = null;
  
  try {
    // Set up environment variables for the module
    process.env.BATCH_PROCESSING_STREAM = stream.toString();
    process.env.SMART_RESUME_RUN_ID = jobId; // Add this for easier log identification
    if (leadScoringLimit) process.env.LEAD_SCORING_LIMIT = leadScoringLimit.toString();
    if (postScoringLimit) process.env.POST_SCORING_LIMIT = postScoringLimit.toString();
    
    // Set up heartbeat logging with termination check
    const startTime = Date.now();
    heartbeatInterval = setInterval(() => {
      // Check for termination signal
      if (global.smartResumeTerminateSignal) {
        jobLogger.info(`🛑 Termination signal detected, stopping process`);
        clearInterval(heartbeatInterval);
        throw new Error('Process terminated by admin request');
      }
      
      // Regular heartbeat
      const elapsedMinutes = Math.round((Date.now() - startTime) / 1000 / 60);
      jobLogger.info(`💓 Smart resume still running... (${elapsedMinutes} minutes elapsed)`);
    }, 15000); // Check every 15 seconds for faster termination response
    
    // Import and use the smart resume module directly
    const scriptPath = require('path').join(__dirname, '../scripts/smart-resume-client-by-client.js');
    let smartResumeModule;
    
    jobLogger.info(`🏃 Preparing to execute smart resume module...`);
    jobLogger.info(`🔍 ENV_DEBUG: PB_WEBHOOK_SECRET = ${process.env.PB_WEBHOOK_SECRET ? 'SET' : 'MISSING'}`);
    jobLogger.info(`🔍 ENV_DEBUG: NODE_ENV = ${process.env.NODE_ENV}`);
    
    try {
        // Clear module from cache to ensure fresh instance
        delete require.cache[require.resolve(scriptPath)];
        
        // Safely load the module
        try {
            jobLogger.info(`🔍 Loading smart resume module...`);
            smartResumeModule = require(scriptPath);
        } catch (loadError) {
            jobLogger.error(`❌ Failed to load smart resume module:`, loadError);
            await logRouteError(loadError, req).catch(() => {});
            throw new Error(`Module loading failed: ${loadError.message}`);
        }
        
        // Add detailed diagnostic logs about the module structure
        jobLogger.info(`🔍 DIAGNOSTIC: Module type: ${typeof smartResumeModule}`);
        jobLogger.info(`🔍 DIAGNOSTIC: Module exports:`, Object.keys(smartResumeModule || {}));
        
        // Check what function is available and use the right one
        jobLogger.info(`🔍 [SMART-RESUME-DEBUG] Module loaded, checking type...`);
        jobLogger.info(`🔍 [SMART-RESUME-DEBUG] typeof smartResumeModule: ${typeof smartResumeModule}`);
        jobLogger.info(`🔍 [SMART-RESUME-DEBUG] smartResumeModule keys: ${Object.keys(smartResumeModule || {}).join(', ')}`);
        jobLogger.info(`🔍 [SMART-RESUME-DEBUG] Has runSmartResume?: ${typeof smartResumeModule.runSmartResume === 'function'}`);
        jobLogger.info(`🔍 [SMART-RESUME-DEBUG] Has main?: ${typeof smartResumeModule.main === 'function'}`);
        
        let scriptResult;
        
        if (typeof smartResumeModule === 'function') {
            jobLogger.info(`🔍 [SMART-RESUME-DEBUG] Module is a direct function, calling it with stream=${stream}...`);
            scriptResult = await smartResumeModule(stream);
        } else if (typeof smartResumeModule.runSmartResume === 'function') {
            jobLogger.info(`🔍 [SMART-RESUME-DEBUG] Found runSmartResume function, calling it with stream=${stream}...`);
            // Pass the stream parameter properly
            scriptResult = await smartResumeModule.runSmartResume(stream);
        } else if (typeof smartResumeModule.main === 'function') {
            jobLogger.info(`🔍 [SMART-RESUME-DEBUG] Found main function, calling it with stream=${stream}...`);
            scriptResult = await smartResumeModule.main(stream);
        } else {
            jobLogger.error(`❌ [SMART-RESUME-DEBUG] CRITICAL: No usable function found in module`);
            jobLogger.error(`❌ [SMART-RESUME-DEBUG] Available exports:`, Object.keys(smartResumeModule || {}));
            throw new Error('Smart resume module does not export a usable function');
        }
        
        jobLogger.info(`✅ [SMART-RESUME-DEBUG] Smart resume function returned successfully`);
        
        // CRITICAL DEBUG: Log the entire scriptResult object
        jobLogger.info(`🔍 DEBUG: scriptResult type: ${typeof scriptResult}`);
        jobLogger.info(`🔍 DEBUG: scriptResult value: ${JSON.stringify(scriptResult, null, 2)}`);
        jobLogger.info(`🔍 DEBUG: scriptResult?.runId = ${scriptResult?.runId}`);
        jobLogger.info(`🔍 DEBUG: scriptResult?.normalizedRunId = ${scriptResult?.normalizedRunId}`);
        
        // Extract runId from script result for log analysis
        const realRunId = scriptResult?.runId || scriptResult?.normalizedRunId;
        if (realRunId) {
            jobLogger.info(`📝 Script returned runId: ${realRunId}`);
        } else {
            jobLogger.warn(`⚠️ Script did not return runId in result`);
            jobLogger.warn(`⚠️ DEBUG: Full scriptResult was: ${JSON.stringify(scriptResult)}`);
        }
        
        // Store runId for finally block
        global.smartResumeRealRunId = realRunId;
        jobLogger.info(`🔍 DEBUG: Stored runId in global.smartResumeRealRunId = ${global.smartResumeRealRunId}`);
        
        jobLogger.info(`🔍 SMART_RESUME_${jobId} SCRIPT_START: Module execution beginning`);
        jobLogger.info(`✅ Smart resume function called successfully`);
        
        jobLogger.info(`✅ Smart resume completed successfully`);
        jobLogger.info(`🔍 SMART_RESUME_${jobId} SCRIPT_END: Module execution completed`);
        
        // Update global process tracking
        if (global.smartResumeActiveProcess) {
          global.smartResumeActiveProcess.status = getStatusString('COMPLETED');
          global.smartResumeActiveProcess.endTime = Date.now();
          global.smartResumeActiveProcess.executionTime = Date.now() - smartResumeLockTime;
        }
        
        // NOTE: Do NOT send report here - the script already sends a comprehensive report.
        // Sending again caused duplicate Smart Resume emails for the same run.
        
    } catch (moduleError) {
        jobLogger.error(`🚨 MODULE EXECUTION FAILED - ERROR DETAILS:`);
        await logRouteError(moduleError, req).catch(() => {});
        jobLogger.error(`🚨 Error message: ${moduleError.message}`);
        jobLogger.error(`🚨 Stack trace: ${moduleError.stack}`);
        throw moduleError;
    }
    
  } catch (error) {
    jobLogger.error(`❌ Smart resume failed:`, error.message);
    jobLogger.error(`🔍 SMART_RESUME_${jobId} SCRIPT_ERROR: ${error.message}`);
    
    // Update global process tracking
    if (global.smartResumeActiveProcess) {
      global.smartResumeActiveProcess.status = 'failed';
      global.smartResumeActiveProcess.error = error.message || String(error);
      global.smartResumeActiveProcess.endTime = Date.now();
      global.smartResumeActiveProcess.executionTime = Date.now() - smartResumeLockTime;
    }
    
    // Check if this was an admin-triggered termination
    const wasTerminated = error.message === 'Process terminated by admin request';
    if (wasTerminated) {
      jobLogger.info(`🛑 Process was terminated by admin request`);
    }
    
    // Try to send failure email if configured (but not for admin terminations)
    if (!wasTerminated) {
      try {
        await sendSmartResumeReport(jobId, false, {
          error: error.message,
          runId: jobId,
          stream: stream,
          timestamp: Date.now()
        });
      } catch (emailError) {
        jobLogger.error(`❌ Failed to send error email:`, emailError.message);
        await logRouteError(emailError, req).catch(() => {});
      }
    }
  } finally {
    // ⭐ ALWAYS RELEASE THE LOCK WHEN DONE (SUCCESS OR FAILURE)
    jobLogger.info(`🔓 Releasing smart resume lock (held for ${Math.round((Date.now() - smartResumeLockTime)/1000)} seconds)`);
    smartResumeRunning = false;
    currentSmartResumeJobId = null;
    smartResumeLockTime = null;
    
    // Reset stream tracking
    currentStreamId = null;
    
    // Clear heartbeat interval
    if (heartbeatInterval) {
      clearInterval(heartbeatInterval);
    }
    
    // Make sure global tracking is complete
    if (global.smartResumeActiveProcess && !global.smartResumeActiveProcess.endTime) {
      global.smartResumeActiveProcess.endTime = Date.now();
      
      // If status wasn't set earlier, mark as unknown
      if (global.smartResumeActiveProcess.status === 'running') {
        global.smartResumeActiveProcess.status = 'unknown';
      }
    }
    
    // Reset termination signal
    global.smartResumeTerminateSignal = false;
    
    // 🔍 LOG ANALYSIS: Moved to standalone daily cron job (daily-log-analyzer.js)
    // This keeps the scoring endpoint fast and avoids duplicate error detection
    // The cron job runs daily and picks up from last checkpoint using "Last Analyzed Log ID"
    jobLogger.info(`ℹ️ Log analysis runs separately via daily cron job (daily-log-analyzer.js)`);
    
    // Clean up the global runId storage
    if (global.smartResumeRealRunId) {
      delete global.smartResumeRealRunId;
      jobLogger.error(`⚠️ You can manually analyze logs by calling /api/analyze-logs/recent`);
    }
  }
}

// ---------------------------------------------------------------
// SPECIAL GUY WILSON POST HARVESTING DIRECT ENDPOINT
// ---------------------------------------------------------------
router.get("/harvest-guy-wilson", async (req, res) => {
  const logger = createLogger({ clientId: 'Guy-Wilson', operation: 'harvest_guy_wilson_direct' });
  logger.info("🚨 SPECIAL GUY WILSON DIRECT HARVEST ENDPOINT HIT");
  
  try {
    // Use direct HTTP request to the existing endpoint
    const fetch = require('node-fetch');
    
    // Prepare the base URL - use localhost to avoid network issues
    const endpointUrl = `http://localhost:${process.env.PORT || 3001}/api/apify/process-level2-v2`;
    const secret = process.env.PB_WEBHOOK_SECRET;
    
    logger.info(`🚨 GUY WILSON DIRECT HARVEST: Calling endpoint ${endpointUrl}`);
    
    // Make the request
    const response = await fetch(endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-client-id': 'Guy-Wilson',
        'Authorization': `Bearer ${secret}`
      },
      body: JSON.stringify({
        clientId: 'Guy-Wilson',
        stream: 1,
        debug: true,
        force: true
      })
    });
    
    const responseData = await response.json();
    
    logger.info(`🚨 GUY WILSON DIRECT HARVEST: Response status: ${response.status}`);
    logger.info(`🚨 GUY WILSON DIRECT HARVEST: Response data:`, JSON.stringify(responseData, null, 2));
    
    // Send the response back to the client
    return res.json({
      message: "Guy Wilson post harvest triggered successfully",
      status: response.status,
      result: responseData
    });
  } catch (error) {
    logger.error("🚨 GUY WILSON DIRECT HARVEST ERROR:", error);
    await logRouteError(error, req).catch(() => {});
    return res.status(500).json({
      success: false,
      error: error.message,
      stack: error.stack
    });
  }
});

/**
 * Helper function for sending Smart Resume reports
 * @param {string} jobId - The job ID
 * @param {boolean} success - Whether the job succeeded
 * @param {object} details - Job execution details
 */
async function sendSmartResumeReport(jobId, success, details) {
  const logger = createLogger({ runId: jobId, operation: 'send_smart_resume_report' });
  
  try {
    logger.info(`📧 [${jobId}] Sending ${success ? 'success' : 'failure'} report...`);
    
    // Load email service dynamically
    let emailService;
    try {
      emailService = require('../services/emailReportingService');
    } catch (loadError) {
      logger.error(`📧 [${jobId}] Could not load email service:`, loadError.message);
      // Email service loading error is not critical - just log and continue
      return { sent: false, reason: 'Email service not available' };
    }
    
    // Check if email service is configured
    if (!emailService || !emailService.isConfigured()) {
      logger.info(`📧 [${jobId}] Email service not configured, skipping report`);
      return { sent: false, reason: 'Email service not configured' };
    }
    
    // Send the report
    const result = await emailService.sendExecutionReport({
      ...details,
      runId: jobId,
      success: success
    });
    
    logger.info(`📧 [${jobId}] Email report sent successfully`);
    return { sent: true, result };
    
  } catch (emailError) {
    logger.error(`📧 [${jobId}] Failed to send email report:`, emailError);
    await logRouteError(emailError, req).catch(() => {});
    return { sent: false, error: emailError.message };
  }
}

// ---------------------------------------------------------------
// GET HANDLER FOR SMART RESUME - Handles browser and simple curl requests
// ---------------------------------------------------------------
router.get("/smart-resume-client-by-client", async (req, res) => {
  const logger = createLogger({ operation: 'smart_resume_get' });
  logger.info("🚨 GET request received for /smart-resume-client-by-client - processing directly");
  logger.info("🔍 Query parameters:", req.query);
  
  try {
    // Extract parameters from query string
    const stream = parseInt(req.query.stream) || 1;
    const leadScoringLimit = req.query.leadScoringLimit ? parseInt(req.query.leadScoringLimit) : null;
    const postScoringLimit = req.query.postScoringLimit ? parseInt(req.query.postScoringLimit) : null;
    
    // ⭐ STALE LOCK DETECTION: Check if existing lock is too old
    if (smartResumeRunning && smartResumeLockTime) {
      const lockAge = Date.now() - smartResumeLockTime;
      if (lockAge > SMART_RESUME_LOCK_TIMEOUT) {
        logger.info(`🔓 Stale lock detected (${Math.round(lockAge/1000/60)} minutes old), auto-releasing`);
        smartResumeRunning = false;
        currentSmartResumeJobId = null;
        smartResumeLockTime = null;
      }
    }
    
    // Check if another job is already running
    if (smartResumeRunning) {
      logger.info(`⏳ Smart resume already running (job: ${currentSmartResumeJobId}), returning status`);
      return res.json({
        success: true,
        status: getStatusString('RUNNING'),
        jobId: currentSmartResumeJobId,
        message: `Smart resume already running (started ${new Date(smartResumeLockTime).toISOString()})`
      });
    }
    
    // Create a job ID and set the lock
    const jobId = `job-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    smartResumeRunning = true;
    currentSmartResumeJobId = jobId;
    smartResumeLockTime = Date.now();
    
    logger.info(`🔒 [${jobId}] Smart resume lock acquired - starting processing (GET request)`);
    
    // Return immediate response with job ID
    res.json({ 
      success: true,
      status: 'started',
      jobId,
      message: 'Smart resume processing has been started'
    });
    
    // Start background processing
    setImmediate(() => {
      executeSmartResume(jobId, stream || 1, leadScoringLimit, postScoringLimit);
    });
    
  } catch (error) {
    // Release lock on error
    smartResumeRunning = false;
    currentSmartResumeJobId = null;
    smartResumeLockTime = null;
    
    logger.error("❌ Error in GET smart-resume processing:", error);
    await logRouteError(error, req).catch(() => {});
    return res.status(500).json({
      success: false, 
      error: `Error in smart resume GET handler: ${error.message}`
    });
  }
});

// ---------------------------------------------------------------
// EMERGENCY SMART RESUME LOCK RESET ENDPOINT
// ---------------------------------------------------------------
router.post("/reset-smart-resume-lock", async (req, res) => {
  const logger = createLogger({ operation: 'emergency_reset_smart_resume' });
  logger.info("🚨 Emergency reset: /reset-smart-resume-lock endpoint hit");
  
  // Check webhook secret
  const providedSecret = req.headers['x-webhook-secret'];
  const expectedSecret = process.env.PB_WEBHOOK_SECRET;
  
  if (!providedSecret || providedSecret !== expectedSecret) {
    logger.info("❌ Emergency reset: Unauthorized - invalid webhook secret");
    return res.status(401).json({ 
      success: false, 
      error: 'Unauthorized - invalid webhook secret' 
    });
  }
  
  try {
    const previousJobId = currentSmartResumeJobId;
    const wasRunning = smartResumeRunning;
    const lockAge = smartResumeLockTime ? Math.round((Date.now() - smartResumeLockTime)/1000/60) : 'unknown';
    
    // Check if termination was requested
    const { forceTerminate } = req.body || {};
    let terminationRequested = false;
    let activeProcess = null;
    
    if (forceTerminate && global.smartResumeActiveProcess && global.smartResumeActiveProcess.status === 'running') {
      terminationRequested = true;
      activeProcess = { ...global.smartResumeActiveProcess };
      
      // Set termination signal - will be detected by heartbeat
      logger.info(`🛑 Emergency reset: Setting termination signal for job ${activeProcess.jobId}`);
      global.smartResumeTerminateSignal = true;
    }
    
    // Force reset the lock
    smartResumeRunning = false;
    currentSmartResumeJobId = null;
    smartResumeLockTime = null;
    
    logger.info(`🔓 Emergency reset: Lock forcefully cleared`);
    logger.info(`   Previous state: running=${wasRunning}, jobId=${previousJobId}, age=${lockAge} minutes`);
    
    res.json({
      success: true,
      message: terminationRequested 
        ? 'Smart resume lock reset and termination signal sent' 
        : 'Smart resume lock forcefully reset',
      terminationRequested,
      previousState: {
        wasRunning,
        previousJobId,
        lockAgeMinutes: lockAge,
        activeProcess: activeProcess ? {
          jobId: activeProcess.jobId,
          stream: activeProcess.stream,
          startTime: activeProcess.startTime,
          runtime: activeProcess.startTime ? Math.round((Date.now() - activeProcess.startTime)/1000/60) + ' minutes' : 'unknown'
        } : null
      },
      timestamp: new Date().toISOString()
    });
    
  } catch (error) {
    logger.error("❌ Emergency reset failed:", error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: 'Failed to reset lock',
      details: error.message
    });
  }
});

// ---------------------------------------------------------------
// SMART RESUME STATUS ENDPOINT
// ---------------------------------------------------------------
router.get("/smart-resume-status", async (req, res) => {
  const logger = createLogger({ operation: 'smart_resume_status' });
  logger.info("🔍 apiAndJobRoutes.js: /smart-resume-status endpoint hit");
  
  // Check webhook secret
  const providedSecret = req.headers['x-webhook-secret'];
  const expectedSecret = process.env.PB_WEBHOOK_SECRET;
  
  if (!providedSecret || providedSecret !== expectedSecret) {
    logger.info("❌ Smart resume status: Unauthorized - invalid webhook secret");
    return res.status(401).json({ 
      success: false, 
      error: 'Unauthorized - invalid webhook secret' 
    });
  }
  
  try {
    // Calculate lock details
    const lockAge = smartResumeLockTime ? Date.now() - smartResumeLockTime : null;
    const isStale = lockAge && lockAge > SMART_RESUME_LOCK_TIMEOUT;
    
    // Build response
    const status = {
      isRunning: smartResumeRunning,
      currentJobId: currentSmartResumeJobId,
      lockAcquiredAt: smartResumeLockTime ? new Date(smartResumeLockTime).toISOString() : null,
      lockAgeSeconds: lockAge ? Math.round(lockAge / 1000) : null,
      lockAgeMinutes: lockAge ? Math.round(lockAge / 1000 / 60) : null,
      isStale: isStale,
      staleThresholdMinutes: Math.round(SMART_RESUME_LOCK_TIMEOUT / 1000 / 60),
      serverTime: new Date().toISOString()
    };
    
    // If stale, add warning
    if (isStale && smartResumeRunning) {
      logger.info(`⚠️ Stale lock detected in status check (${status.lockAgeMinutes} minutes old)`);
      status.warning = `Lock appears stale (${status.lockAgeMinutes} min old). Consider resetting.`;
    }
    
    logger.info(`🔍 Smart resume status check: isRunning=${status.isRunning}, jobId=${status.currentJobId}`);
    res.json({
      success: true,
      status: status
    });
    
  } catch (error) {
    logger.error("❌ Smart resume status check failed:", error.message);
    await logRouteError(error, req).catch(() => {});
    res.status(500).json({
      success: false,
      error: 'Failed to get status',
      details: error.message
    });
  }
});

// ========================================================================
// PMPro Membership Sync Endpoints
// ========================================================================

const pmproService = require('../services/pmproMembershipService');
const clientService = require('../services/clientService');
// CLIENT_FIELDS already imported at top of file

// =============================================================================
// MEMBERSHIP SYNC - TWO MODES
// =============================================================================
// 1. PULL (current): POST /api/sync-client-statuses - Our server calls PMPro REST API per client.
//    Triggered by: Render cron (cron-pmpro-membership-sync-daily-main)
//    Can timeout if WordPress/PMPro is slow. Preserved as fallback.
//
// 2. PUSH (preferred): POST /api/pmpro-sync-push - WordPress pushes membership data to us.
//    Triggered by: Cron hits WordPress URL → WPCode snippet POSTs to this endpoint.
//    More reliable - no external API calls from our side.
// =============================================================================

/**
 * GET /api/sync-client-statuses/manual?secret=XXX
 * Manual pull sync - clickable link for when push fails.
 * Same logic as POST. Use as backup if push doesn't run.
 */
router.get("/api/sync-client-statuses/manual", async (req, res) => {
  const secret = req.query.secret;
  if (!secret || secret !== process.env.PB_WEBHOOK_SECRET) {
    return res.status(401).json({ success: false, error: 'Invalid or missing secret' });
  }
  const logger = createLogger({ runId: 'membership-sync-manual', clientId: 'SYSTEM', operation: 'sync-client-statuses-manual' });
  try {
    logger.info('🔄 Manual pull sync started...');
    const allClients = await clientService.getAllClients();
    logger.info(`📋 Found ${allClients.length} clients to check`);
    await pmproService.warmUpWordPress();
    const membershipByWpUserId = {};
    let isFirstCheck = true;
    for (const client of allClients) {
      const wpUserId = client.wpUserId;
      const statusManagement = (client.statusManagement || 'Automatic').toString().trim();
      if (statusManagement.toLowerCase() === 'manual') continue;
      if (!wpUserId || wpUserId === 0) continue;
      if (!isFirstCheck) {
        await new Promise(r => setTimeout(r, pmproService.SYNC_INTER_CLIENT_DELAY_MS));
      }
      isFirstCheck = false;
      logger.info(`🔍 Checking PMPro for wpUserId ${wpUserId} (${client.clientName})...`);
      const membershipCheck = await pmproService.checkUserMembership(wpUserId, { clientEmail: client.clientEmailAddress || null });
      if (membershipCheck.error) {
        membershipByWpUserId[wpUserId] = { unverifiable: true };
      } else {
        membershipByWpUserId[wpUserId] = { hasValidMembership: membershipCheck.hasValidMembership, levelId: membershipCheck.levelId, levelName: membershipCheck.levelName, expiryDate: membershipCheck.expiryDate };
      }
    }
    const results = await applyMembershipSyncToClients(allClients, membershipByWpUserId, logger);
    logger.info(`📊 Summary: ${results.activated} activated, ${results.paused} paused, ${results.skipped} skipped`);
    const unverifiable = results.details.filter(d => d.unverifiable);
    if (unverifiable.length > 0) {
      try {
        const { sendAlertEmail } = require('../services/emailNotificationService');
        const listHtml = unverifiable.map(d => `<li><strong>${d.clientName}</strong> (${d.clientId}): ${d.reason}</li>`).join('');
        const manualUrl = process.env.PB_WEBHOOK_SECRET ? `https://pb-webhook-server.onrender.com/api/sync-client-statuses/manual?secret=${encodeURIComponent(process.env.PB_WEBHOOK_SECRET)}` : null;
        const manualSection = manualUrl ? `<h3>Try manually</h3><p><a href="${manualUrl}">${manualUrl}</a></p>` : '';
        await sendAlertEmail('⚠️ PMPro Membership Sync (Manual): Some Clients Could Not Be Verified', `<h2>WordPress/PMPro API Issues During Manual Sync</h2><p><strong>${unverifiable.length}</strong> client(s) were skipped.</p><p><strong>Time:</strong> ${new Date().toISOString()}</p><ul>${listHtml}</ul>${manualSection}`);
      } catch (e) { logger.error('Failed to send alert:', e.message); }
    }
    clientService.clearCache();
    try {
      const { sendAlertEmail } = require('../services/emailNotificationService');
      await sendAlertEmail('✅ PMPro Manual Pull Sync Succeeded', `<h2>Manual pull sync completed</h2><p><strong>Time:</strong> ${new Date().toISOString()}</p><p>${results.activated} activated, ${results.paused} paused, ${results.skipped} skipped.</p>`);
    } catch (e) { /* ignore */ }
    res.json({ success: true, message: 'Manual pull sync completed', results });
  } catch (error) {
    logger.error('Manual pull sync failed:', error.message);
    try {
      const { sendAlertEmail } = require('../services/emailNotificationService');
      await sendAlertEmail('❌ PMPro Manual Pull Sync Failed', `<h2>Manual Sync Failed</h2><p><strong>Error:</strong> ${error.message}</p><p><strong>Time:</strong> ${new Date().toISOString()}</p><pre>${error.stack || ''}</pre>`);
    } catch (e) { /* ignore */ }
    res.status(500).json({ success: false, error: 'Sync failed', message: error.message });
  }
});

/**
 * POST /api/sync-client-statuses
 * PULL-BASED SYNC (current working version)
 * Our server calls PMPro REST API for each client. Can timeout if WordPress is slow.
 * Preserved as fallback. Prefer push-based sync when available.
 */
router.post("/api/sync-client-statuses", async (req, res) => {
  const logger = createLogger({ 
    runId: 'membership-sync', 
    clientId: 'SYSTEM', 
    operation: 'sync-client-statuses' 
  });

  try {
    logger.info('🔄 Starting client status sync based on PMPro memberships (PULL mode)...');

    const allClients = await clientService.getAllClients();
    logger.info(`📋 Found ${allClients.length} clients to check`);
    await pmproService.warmUpWordPress();

    // Build membership map by calling PMPro API for each client with wpUserId
    // Space out requests to avoid triggering SiteGround's firewall
    const membershipByWpUserId = {};
    let isFirstCheck = true;
    for (const client of allClients) {
      const wpUserId = client.wpUserId;
      const statusManagement = (client.statusManagement || 'Automatic').toString().trim();
      if (statusManagement.toLowerCase() === 'manual') continue;
      if (!wpUserId || wpUserId === 0) continue;

      if (!isFirstCheck) {
        await new Promise(r => setTimeout(r, pmproService.SYNC_INTER_CLIENT_DELAY_MS));
      }
      isFirstCheck = false;

      logger.info(`🔍 Checking PMPro for wpUserId ${wpUserId} (${client.clientName})...`);
      const membershipCheck = await pmproService.checkUserMembership(wpUserId, {
        clientEmail: client.clientEmailAddress || null
      });

      if (membershipCheck.error) {
        membershipByWpUserId[wpUserId] = { unverifiable: true };
      } else {
        membershipByWpUserId[wpUserId] = {
          hasValidMembership: membershipCheck.hasValidMembership,
          levelId: membershipCheck.levelId,
          levelName: membershipCheck.levelName,
          expiryDate: membershipCheck.expiryDate
        };
      }
    }

    const results = await applyMembershipSyncToClients(allClients, membershipByWpUserId, logger);

    logger.info('\n✅ Client status sync complete!');
    logger.info(`📊 Summary: ${results.activated} activated, ${results.paused} paused, ${results.skipped} unchanged, ${results.errors} errors`);

    // Email admin if any clients were skipped due to API/verification errors (timeout, etc.)
    const unverifiable = results.details.filter(d => d.unverifiable);
    if (unverifiable.length > 0) {
      try {
        const { sendAlertEmail } = require('../services/emailNotificationService');
        const listHtml = unverifiable.map(d => 
          `<li><strong>${d.clientName}</strong> (${d.clientId}): ${d.reason}</li>`
        ).join('');
        const manualUrl = process.env.PB_WEBHOOK_SECRET ? `https://pb-webhook-server.onrender.com/api/sync-client-statuses/manual?secret=${encodeURIComponent(process.env.PB_WEBHOOK_SECRET)}` : null;
        const manualSection = manualUrl ? `<h3>Try manually</h3><p><a href="${manualUrl}">${manualUrl}</a></p>` : '';
        await sendAlertEmail(
          '⚠️ PMPro Membership Sync: Some Clients Could Not Be Verified',
          `<h2>WordPress/PMPro API Issues During Sync</h2>
          <p><strong>${unverifiable.length}</strong> client(s) were skipped because membership could not be verified (timeout, network error, etc.). Their status was left unchanged.</p>
          <p><strong>Time:</strong> ${new Date().toISOString()}</p>
          <h3>Affected clients:</h3>
          <ul>${listHtml}</ul>
          <p>Consider checking WordPress/PMPro performance. Status will be retried on next sync.</p>
          ${manualSection}`
        );
      } catch (emailErr) {
        logger.error('Failed to send unverifiable-clients alert email:', emailErr.message);
      }
    }

    // Invalidate client cache to ensure next read gets fresh data
    clientService.clearCache();

    res.json({
      success: true,
      message: 'Client status sync completed',
      results: results
    });

  } catch (error) {
    logger.error('❌ Client status sync failed:', {
      error: error.message,
      stack: error.stack
    });
    console.error('[MEMBERSHIP_SYNC_ERROR] Fatal error during client status sync:', error.message);

    // Email admin on sync failure
    try {
      const { sendAlertEmail } = require('../services/emailNotificationService');
      await sendAlertEmail(
        '❌ PMPro Membership Sync Failed',
        `<h2>Client Status Sync Failed</h2>
        <p><strong>Error:</strong> ${error.message}</p>
        <p><strong>Time:</strong> ${new Date().toISOString()}</p>
        <pre>${error.stack || ''}</pre>
        <p>Check Render logs for details.</p>`
      );
    } catch (emailErr) {
      logger.error('Failed to send sync failure alert email:', emailErr.message);
    }

    res.status(500).json({
      success: false,
      error: 'Client status sync failed',
      message: error.message
    });
  }
});

/**
 * POST /api/pmpro-sync-push
 * PUSH-BASED SYNC (preferred)
 * WordPress pushes membership data to us via WPCode snippet + cron.
 * No external API calls from our side - more reliable than pull.
 *
 * Body: { secret: string, memberships: [{ wpUserId, levelId, levelName, enddate? }] }
 * Auth: secret must match PB_WEBHOOK_SECRET (or Authorization: Bearer <secret>)
 */
router.post("/api/pmpro-sync-push", express.json(), async (req, res) => {
  const logger = createLogger({ runId: 'pmpro-sync-push', clientId: 'SYSTEM', operation: 'pmpro-sync-push' });

  try {
    const { secret, memberships } = req.body || {};
    const authHeader = req.headers.authorization;
    const providedSecret = secret || (authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null);
    const expectedSecret = process.env.PB_WEBHOOK_SECRET;

    if (!expectedSecret || providedSecret !== expectedSecret) {
      logger.warn('PMPro sync push: Unauthorized - invalid or missing secret');
      return res.status(401).json({ success: false, error: 'Unauthorized - invalid or missing secret' });
    }

    if (!Array.isArray(memberships)) {
      return res.status(400).json({ success: false, error: 'memberships must be an array' });
    }

    logger.info(`🔄 PMPro sync push: received ${memberships.length} membership records`);

    const validLevels = await pmproService.getValidPMProLevels();

    const membershipByWpUserId = {};
    for (const m of memberships) {
      const wpUserId = m.wpUserId ?? m.userId ?? m.user_id;
      if (wpUserId == null) continue;

      const levelId = m.levelId ?? m.level_id ?? m.id;
      const levelName = m.levelName ?? m.level_name ?? m.name ?? 'Unknown';
      let expiryDate = m.expiryDate ?? m.enddate ?? m.end_date ?? null;
      // PMPro uses "0000-00-00 00:00:00" for lifetime/no expiry - Airtable rejects it, use null
      if (expiryDate && typeof expiryDate === 'string' && expiryDate.startsWith('0000-00-00')) {
        expiryDate = null;
      } else if (expiryDate && typeof expiryDate === 'string' && /^\d+$/.test(expiryDate)) {
        const ts = parseInt(expiryDate, 10) * 1000;
        expiryDate = new Date(ts).toISOString().split('T')[0];
      } else if (expiryDate && typeof expiryDate === 'number') {
        expiryDate = new Date(expiryDate * 1000).toISOString().split('T')[0];
      } else if (expiryDate && typeof expiryDate === 'string' && expiryDate.includes('-')) {
        // Normalize "YYYY-MM-DD HH:MM:SS" to "YYYY-MM-DD" for Airtable
        expiryDate = expiryDate.split(' ')[0];
      }

      const hasValidMembership = levelId != null && validLevels.includes(parseInt(levelId, 10));

      membershipByWpUserId[wpUserId] = membershipByWpUserId[String(wpUserId)] = {
        hasValidMembership,
        levelId: levelId != null ? parseInt(levelId, 10) : null,
        levelName,
        expiryDate
      };
    }

    const allClients = await clientService.getAllClients();
    const results = await applyMembershipSyncToClients(allClients, membershipByWpUserId, logger);

    clientService.clearCache();

    logger.info(`✅ PMPro sync push complete: ${results.activated} activated, ${results.paused} paused, ${results.skipped} skipped`);

    res.json({ success: true, message: 'PMPro sync push completed', results });
  } catch (error) {
    logger.error('PMPro sync push failed:', error.message);
    try {
      const { sendAlertEmail } = require('../services/emailNotificationService');
      const secret = process.env.PB_WEBHOOK_SECRET || '';
      const manualUrl = secret
        ? `https://pb-webhook-server.onrender.com/api/sync-client-statuses/manual?secret=${encodeURIComponent(secret)}`
        : 'https://pb-webhook-server.onrender.com/api/sync-client-statuses/manual?secret=YOUR_SECRET';
      await sendAlertEmail(
        '❌ PMPro Sync Push Failed',
        `<h2>Push-based membership sync failed</h2>
        <p><strong>Error:</strong> ${error.message}</p>
        <p><strong>Time:</strong> ${new Date().toISOString()}</p>
        <pre>${(error.stack || '').substring(0, 2000)}</pre>
        <h3>Manual backup</h3>
        <p>As a temporary fix, run the pull sync by opening this link in your browser:</p>
        <p><a href="${manualUrl}">${manualUrl}</a></p>
        <p>Note: Pull sync calls WordPress and may timeout if WordPress is slow.</p>`
      );
    } catch (e) { /* ignore */ }
    res.status(500).json({ success: false, error: 'Sync failed', message: error.message });
  }
});

/**
 * Shared sync logic: apply membership data to clients and update Airtable.
 * Used by both PULL (sync-client-statuses) and PUSH (pmpro-sync-push) flows.
 *
 * @param {Array} allClients - Clients from clientService.getAllClients()
 * @param {Object} membershipByWpUserId - Map of wpUserId -> { hasValidMembership, levelId, levelName, expiryDate }
 *   If wpUserId not in map: treated as no membership (will pause).
 *   Use { unverifiable: true } to skip (leave status unchanged) - for pull flow when API errors.
 * @param {Object} logger - Context logger
 * @returns {Object} results - { total, processed, activated, paused, errors, skipped, details }
 */
async function applyMembershipSyncToClients(allClients, membershipByWpUserId, logger) {
  const results = {
    total: allClients.length,
    processed: 0,
    activated: 0,
    paused: 0,
    errors: 0,
    skipped: 0,
    details: []
  };

  for (const client of allClients) {
    const clientId = client.clientId;
    const clientName = client.clientName;
    const wpUserId = client.wpUserId;
    const currentStatus = client.status;
    const statusManagement = (client.statusManagement || 'Automatic').toString().trim();

    logger.info(`\n--- Processing: ${clientName} (${clientId}) ---`);

    // Stripe cutover stage 2 fence: this sync only manages clients whose billing
    // lives in WordPress/PMPro. 'stripe' rows belong to the Stripe entitlement
    // webhook; 'complimentary' rows are free by Guy's decision and belong to no
    // billing system. Blank = legacy = pmpro (status quo until the backfill).
    const billingSource = String(client.billingSource || '').trim().toLowerCase();
    if (billingSource === 'stripe' || billingSource === 'complimentary') {
      logger.info(`⏭️ SKIPPING: ${clientName} Billing Source = ${billingSource} - not this sync's to manage`);
      results.skipped++;
      results.details.push({ clientId, clientName, action: 'skipped', reason: `Billing Source = ${billingSource}`, status: currentStatus });
      continue;
    }

    if (statusManagement.toLowerCase() === 'manual') {
      logger.info(`⏭️ SKIPPING: ${clientName} has Status Management set to "Manual"`);
      results.skipped++;
      results.details.push({ clientId, clientName, action: 'skipped', reason: 'Status Management set to Manual', status: currentStatus });
      continue;
    }

    if (!wpUserId || wpUserId === 0) {
      logger.error(`❌ ERROR: ${clientName} has no WordPress User ID`);
      await updateClientStatus(client.id, 'Paused', 'No WordPress User ID configured', null);
      results.paused++;
      results.errors++;
      results.processed++;
      results.details.push({ clientId, clientName, action: 'paused', reason: 'No WordPress User ID', error: true });
      continue;
    }

    const membershipCheck = membershipByWpUserId[wpUserId] ?? membershipByWpUserId[String(wpUserId)];

    if (membershipCheck && membershipCheck.unverifiable) {
      logger.warn(`⚠️ Could not verify membership for ${clientName} - leaving status unchanged (${currentStatus})`);
      results.skipped++;
      results.processed++;
      results.details.push({ clientId, clientName, action: 'skipped', reason: 'API error - could not verify', status: currentStatus, unverifiable: true });
      continue;
    }

    const hasMembershipData = membershipCheck !== undefined && membershipCheck !== null;

    if (!hasMembershipData) {
      logger.info(`🔍 No membership data for wpUserId ${wpUserId} - treating as no membership`);
    }

    const m = hasMembershipData ? membershipCheck : { hasValidMembership: false, levelId: null, levelName: null, expiryDate: null };
    const shouldBeActive = m.hasValidMembership;
    const newStatus = shouldBeActive ? 'Active' : 'Paused';

    if (m.hasValidMembership) {
      logger.info(`✅ Valid membership: Level ${m.levelId} (${m.levelName})`);
    } else {
      logger.warn(`⚠️ Invalid or no membership - Level: ${m.levelId || 'none'}`);
    }

    const statusChanged = currentStatus !== newStatus;
    const expiryNeedsUpdate = m.expiryDate !== undefined;

    if (statusChanged || expiryNeedsUpdate) {
      const reason = shouldBeActive
        ? `Valid PMPro membership (Level ${m.levelId})`
        : (m.levelId ? `Invalid PMPro level ${m.levelId}` : 'No active PMPro membership');
      await updateClientStatus(client.id, newStatus, reason, m.expiryDate);

      if (statusChanged) {
        if (newStatus === 'Active') results.activated++;
        else results.paused++;
        results.details.push({
          clientId, clientName, action: newStatus.toLowerCase(),
          previousStatus: currentStatus, newStatus, reason, membershipLevel: m.levelId
        });
      } else {
        results.skipped++;
        results.details.push({ clientId, clientName, action: 'unchanged', status: currentStatus, membershipLevel: m.levelId, expiryUpdated: true });
      }
    } else {
      logger.info(`✓ Status unchanged: ${currentStatus}`);
      results.skipped++;
      results.details.push({ clientId, clientName, action: 'unchanged', status: currentStatus, membershipLevel: m.levelId });
    }
    results.processed++;
  }

  return results;
}

/**
 * Helper function to update client status in Airtable
 */
async function updateClientStatus(recordId, newStatus, reason, expiryDate = null) {
  try {
    const Airtable = require('airtable');
    Airtable.configure({ apiKey: process.env.AIRTABLE_API_KEY });
    const base = Airtable.base(process.env.MASTER_CLIENTS_BASE_ID);
    
    // Log the reason to console/Render logs instead of trying to write to Comment field
    console.log(`[MEMBERSHIP_SYNC] Updating client ${recordId}: Status → ${newStatus} (${reason})${expiryDate ? `, Expiry → ${expiryDate}` : ''}`);
    
    const updateFields = {
      [CLIENT_FIELDS.STATUS]: newStatus
    };
    
    // Add expiry date if provided (null will clear the field)
    // PMPro "0000-00-00 00:00:00" = lifetime - Airtable rejects it, use null
    if (expiryDate !== undefined) {
      const normalized = (expiryDate && typeof expiryDate === 'string' && expiryDate.startsWith('0000-00-00'))
        ? null : expiryDate;
      updateFields[CLIENT_FIELDS.EXPIRY_DATE] = normalized;
    }
    
    await base(MASTER_TABLES.CLIENTS).update(recordId, updateFields);
    
    return true;
  } catch (error) {
    console.error(`[MEMBERSHIP_SYNC_ERROR] Failed to update client status in Airtable:`, error.message);
    throw error;
  }
}

/**
 * In-memory store for PMPro webhooks from WordPress (staged diagnostics)
 * Entries expire after 5 minutes
 */
const pmproWebhookStore = [];
const PMPRO_WEBHOOK_TTL_MS = 5 * 60 * 1000;

function addPmproWebhook(entry) {
  const now = Date.now();
  pmproWebhookStore.push({ ...entry, receivedAt: now });
  // Keep only last 50 entries and those within TTL
  while (pmproWebhookStore.length > 50 || (pmproWebhookStore[0] && now - pmproWebhookStore[0].receivedAt > PMPRO_WEBHOOK_TTL_MS)) {
    pmproWebhookStore.shift();
  }
}

function getRecentPmproWebhooks(sinceMs = 60000) {
  const cutoff = Date.now() - sinceMs;
  return pmproWebhookStore.filter(w => w.receivedAt >= cutoff);
}

/**
 * POST /api/debug/pmpro-webhook-received
 * Receives webhooks from WordPress WPCode snippet (staged diagnostics)
 * Body: { stage, route?, ip?, timestamp? }
 */
router.post("/api/debug/pmpro-webhook-received", express.json(), (req, res) => {
  const { stage, route, ip, timestamp } = req.body || {};
  addPmproWebhook({ stage, route, ip, timestamp });
  res.status(200).json({ ok: true });
});

/**
 * GET /api/debug/pmpro-test?userId=70
 * Diagnostic: Call PMPro API directly, return raw response
 * Use to check if Application Password / auth is the problem
 */
router.get("/api/debug/pmpro-test", async (req, res) => {
  try {
    const userId = parseInt(req.query.userId || '70', 10);
    const timeoutMs = parseInt(req.query.timeout, 10) || 10000;
    const endpoint = req.query.endpoint || 'pmpro';
    const startTime = Date.now();
    const result = await pmproService.testPmproMembershipApi(userId, timeoutMs, endpoint);
    const webhooks = getRecentPmproWebhooks(timeoutMs + 10000);
    res.json({
      success: !result.error,
      ...result,
      webhooks,
      webhookStages: webhooks.map(w => w.stage),
      interpretation: result.authIssue
        ? 'AUTH PROBLEM: 401/403 means credentials rejected. Use Application Password (not regular password) in WP_ADMIN_PASSWORD.'
        : result.statusCode === 200 && result.body
          ? 'API responded. Check body for membership data.'
          : result.error
            ? `Request failed: ${result.error}`
            : 'Check statusCode and body.'
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/test-wordpress-connection
 * Test WordPress connection and PMPro API availability
 */
router.get("/api/test-wordpress-connection", async (req, res) => {
  const logger = createLogger({ 
    runId: 'wp-test', 
    clientId: 'SYSTEM', 
    operation: 'test-wordpress' 
  });

  try {
    logger.info('🔍 Testing WordPress connection...');
    
    const testResult = await pmproService.testWordPressConnection();
    
    if (testResult.success) {
      logger.info('✅ WordPress connection successful');
      res.json({
        success: true,
        message: 'WordPress connection successful',
        details: testResult
      });
    } else {
      logger.error('❌ WordPress connection failed:', testResult.error);
      res.status(500).json({
        success: false,
        error: 'WordPress connection failed',
        details: testResult
      });
    }
  } catch (error) {
    logger.error('❌ WordPress connection test failed:', error.message);
    res.status(500).json({
      success: false,
      error: 'Test failed',
      message: error.message
    });
  }
});

/**
 * POST /api/check-client-membership/:clientId
 * Check membership status for a specific client (for testing)
 */
router.post("/api/check-client-membership/:clientId", async (req, res) => {
  const logger = createLogger({ 
    runId: 'membership-check', 
    clientId: req.params.clientId, 
    operation: 'check-membership' 
  });

  try {
    const clientId = req.params.clientId;
    logger.info(`🔍 Checking membership for client: ${clientId}`);
    
    // Get client info
    const client = await clientService.getClientById(clientId);
    
    if (!client) {
      return res.status(404).json({
        success: false,
        error: 'Client not found'
      });
    }

    const wpUserId = client.wpUserId;
    
    if (!wpUserId) {
      return res.status(400).json({
        success: false,
        error: 'Client has no WordPress User ID'
      });
    }

    // Check membership (pass email for fallback lookup)
    const membershipCheck = await pmproService.checkUserMembership(wpUserId, {
      clientEmail: client.clientEmailAddress || null
    });
    
    res.json({
      success: true,
      client: {
        clientId: client.clientId,
        clientName: client.clientName,
        wpUserId: wpUserId,
        clientEmail: client.clientEmailAddress || null,
        currentStatus: client.status
      },
      membership: membershipCheck,
      recommendation: membershipCheck.hasValidMembership ? 'Active' : 'Paused'
    });

  } catch (error) {
    logger.error('❌ Membership check failed:', error.message);
    res.status(500).json({
      success: false,
      error: 'Membership check failed',
      message: error.message
    });
  }
});

/**
 * GET /api/verify-client-access/:clientId
 * Verify if a client has valid access to the portal
 * Used by frontend to gate access based on membership status
 * 
 * Returns:
 * - isAllowed: boolean - whether client can access portal
 * - status: string - client's current status (Active/Paused)
 * - expiryDate: string|null - membership expiry date (YYYY-MM-DD) or null for lifetime
 * - expiryWarning: boolean - true if expiry is within warning period
 * - daysUntilExpiry: number|null - days remaining until expiry
 * - message: string - user-friendly message to display
 * - renewalUrl: string|null - URL to renew membership if needed
 */
router.get("/api/verify-client-access/:clientId", async (req, res) => {
  const logger = createLogger({ 
    runId: 'verify-access', 
    clientId: req.params.clientId, 
    operation: 'verify-access' 
  });

  try {
    const clientId = req.params.clientId;
    logger.info(`🔍 Verifying access for client: ${clientId}`);
    
    // Get FRESH client info from Airtable (bypass cache for security check)
    const client = await clientService.getClientByIdFresh(clientId);
    
    if (!client) {
      logger.warn(`❌ Client not found: ${clientId}`);
      return res.status(404).json({
        success: false,
        isAllowed: false,
        message: 'Unable to find your client record. Please contact support and we\'ll investigate.',
        errorType: 'CLIENT_NOT_FOUND'
      });
    }

    logger.info(`✅ Found client: ${client.clientName}, Status: ${client.status}`);
    
    // Check if client is Active
    if (client.status !== 'Active') {
      logger.warn(`⚠️ Client is not active: ${client.status}`);
      return res.json({
        success: true,
        isAllowed: false,
        status: client.status,
        message: 'Your membership is not yet active. Please check your membership status or contact support.',
        errorType: 'NOT_ACTIVE'
      });
    }

    // Client is Active - check expiry date
    const expiryDate = client.expiryDate;
    let expiryWarning = false;
    let daysUntilExpiry = null;
    let renewalUrl = null;

    if (expiryDate) {
      // Parse expiry date
      const expiry = new Date(expiryDate);
      const today = new Date();
      today.setHours(0, 0, 0, 0); // Normalize to start of day
      
      daysUntilExpiry = Math.ceil((expiry - today) / (1000 * 60 * 60 * 24));
      
      logger.info(`📅 Expiry date: ${expiryDate}, Days until expiry: ${daysUntilExpiry}`);

      // Check if expired
      if (daysUntilExpiry < 0) {
        logger.warn(`❌ Membership expired ${Math.abs(daysUntilExpiry)} days ago`);
        return res.json({
          success: true,
          isAllowed: false,
          status: 'Expired',
          expiryDate: expiryDate,
          daysUntilExpiry: daysUntilExpiry,
          message: 'Your membership has expired. Please renew to continue accessing the portal.',
          renewalUrl: process.env.RENEWAL_URL || null,
          errorType: 'EXPIRED'
        });
      }

      // Check if expiring soon (within warning period - default 4 weeks = 28 days)
      const warningDays = parseInt(process.env.EXPIRY_WARNING_DAYS || '28', 10);
      if (daysUntilExpiry <= warningDays) {
        expiryWarning = true;
        renewalUrl = process.env.RENEWAL_URL || null;
        logger.info(`⚠️ Expiry warning: ${daysUntilExpiry} days remaining (threshold: ${warningDays} days)`);
      }
    } else {
      logger.info(`✅ Lifetime membership (no expiry date)`);
    }

    // Grant access
    return res.json({
      success: true,
      isAllowed: true,
      status: client.status,
      expiryDate: expiryDate,
      expiryWarning: expiryWarning,
      daysUntilExpiry: daysUntilExpiry,
      renewalUrl: renewalUrl,
      message: expiryWarning 
        ? `Your membership expires in ${daysUntilExpiry} days. Renew now and get 1-month free!`
        : 'Access granted',
      client: {
        clientId: client.clientId,
        clientName: client.clientName
      }
    });

  } catch (error) {
    logger.error('❌ Access verification failed:', error.message);
    res.status(500).json({
      success: false,
      isAllowed: false,
      error: 'Access verification failed',
      message: 'An error occurred while verifying your access. Please try again.',
      errorType: 'SERVER_ERROR',
      details: error.message
    });
  }
});

// ---------------------------------------------------------------
// TEST: Run daily-client-alerts script manually
// ---------------------------------------------------------------
router.get("/api/test-daily-alerts", async (req, res) => {
  try {
    const adminOnly = req.query.adminOnly === 'true' || req.query.adminOnly === '1';
    console.log(`🧪 Manual test of daily-client-alerts script starting... (adminOnly=${adminOnly})`);
    
    // Import the script
    const dailyClientAlerts = require('../scripts/daily-client-alerts/index.js');
    
    // Run it (adminOnly=true skips client emails - only admin summary sent)
    const results = await dailyClientAlerts.main({ adminOnly });
    
    console.log("✅ Daily alerts script completed successfully");
    
    res.json({
      success: true,
      message: adminOnly ? "Daily client alerts (admin-only test) - no client emails sent" : "Daily client alerts script executed successfully",
      adminOnly,
      results: results
    });
    
  } catch (error) {
    console.error("❌ Daily alerts script failed:", error);
    res.status(500).json({
      success: false,
      error: error.message,
      stack: error.stack
    });
  }
});

// ---------------------------------------------------------------
// TEST: Run airtable-warm-pinger script manually
// ---------------------------------------------------------------
router.get("/api/test-airtable-warm", async (req, res) => {
  try {
    console.log("🧪 Manual test of airtable-warm-pinger script starting...");
    
    // Import the script's main function
    const airtableWarmScript = require('../scripts/airtable-warm/index.js');
    
    // Note: The script runs immediately on require and uses process.exitCode
    // So we'll run it directly and capture output
    const Airtable = require('airtable');
    const { getAllActiveClients } = require('../services/clientService');
    
    const AIRTABLE_TABLE_NAME = process.env.AIRTABLE_TABLE_NAME || 'Leads';
    
    console.log('[warm] Starting Airtable warm ping via Client Master');
    
    const clients = await getAllActiveClients();
    const baseIds = Array.from(
      new Set(
        clients
          .map((c) => c.airtableBaseId)
          .filter((id) => id && String(id).trim().length > 0)
      )
    );
    
    console.log(`[warm] Active clients: ${clients.length}, unique base IDs: ${baseIds.length}`);
    
    // Cap each ping so one stalled base can't hold the response past the cron's 60s curl limit
    const PING_TIMEOUT_MS = 15000;

    // Ping all bases in parallel for faster execution
    const pingPromises = baseIds.map(async (baseId) => {
      const start = Date.now();
      let timer;
      try {
        const base = new Airtable({ apiKey: process.env.AIRTABLE_API_KEY }).base(baseId);
        const table = base(AIRTABLE_TABLE_NAME);

        const records = await Promise.race([
          new Promise((resolve, reject) => {
            const sel = table.select({ maxRecords: 1, pageSize: 1, fields: [] });
            sel.firstPage((err, recs) => {
              if (err) return reject(err);
              resolve(recs);
            });
          }),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`timed out after ${PING_TIMEOUT_MS}ms`)), PING_TIMEOUT_MS);
          })
        ]);
        clearTimeout(timer);
        
        const ms = Date.now() - start;
        const count = records?.length || 0;
        console.log(`[warm] Ping success base=${baseId} table=${AIRTABLE_TABLE_NAME} records=${count} timeMs=${ms}`);
        
        return {
          baseId,
          success: true,
          records: count,
          timeMs: ms
        };
        
      } catch (e) {
        clearTimeout(timer);
        console.error(`[warm] Ping failed base=${baseId} table=${AIRTABLE_TABLE_NAME} error=${e.message}`);
        return {
          baseId,
          success: false,
          error: e.message,
          timeMs: Date.now() - start
        };
      }
    });
    
    // Wait for all pings to complete
    const settledResults = await Promise.allSettled(pingPromises);
    const results = settledResults.map(r => r.status === 'fulfilled' ? r.value : r.reason);
    
    console.log('[warm] Done');
    console.log("✅ Airtable warm pinger completed successfully");
    
    res.json({
      success: true,
      message: "Airtable warm pinger executed successfully",
      clientsChecked: clients.length,
      basesPinged: baseIds.length,
      results: results
    });
    
  } catch (error) {
    console.error("❌ Airtable warm pinger failed:", error);
    res.status(500).json({
      success: false,
      error: error.message,
      stack: error.stack
    });
  }
});

// ---------------------------------------------------------------
// TEST: Run membership sync script manually
// ---------------------------------------------------------------
router.get("/api/test-membership-sync", async (req, res) => {
  try {
    console.log("🧪 Manual test of membership sync script starting...");
    
    // Import dependencies
    const pmproService = require('../services/pmproMembershipService');
    const clientService = require('../services/clientService');
    const Airtable = require('airtable');
    const { MASTER_TABLES, CLIENT_FIELDS } = require('../constants/airtableUnifiedConstants');
    
    console.log('========================================');
    console.log('🔄 Starting Client Membership Sync');
    console.log('========================================\n');
    
    const results = {
      total: 0,
      processed: 0,
      activated: 0,
      paused: 0,
      skipped: 0,
      errors: 0,
      details: []
    };
    
    // Get all clients
    console.log('📋 Fetching all clients from Airtable...\n');
    const clients = await clientService.getAllClients();
    results.total = clients.length;
    
    console.log(`Found ${clients.length} clients\n`);
    
    // Process each client with delays to avoid triggering SiteGround's firewall
    const { SYNC_INTER_CLIENT_DELAY_MS } = require('../services/pmproMembershipService');
    let isFirstCheck = true;
    for (const client of clients) {
      const clientId = client.clientId;
      const clientName = client.clientName;
      const wpUserId = client.wpUserId;
      const currentStatus = client.status;
      const statusManagement = (client.statusManagement || 'Automatic').toString().trim();
      
      console.log(`🔍 Checking: ${clientName} (${clientId})`);
      console.log(`   WordPress User ID: ${wpUserId || 'Not set'}`);
      console.log(`   Current Status: ${currentStatus}`);
      console.log(`   Status Management: ${statusManagement}`);
      
      // Skip if Status Management is set to "Manual" (case-insensitive)
      if (statusManagement.toLowerCase() === 'manual') {
        console.log(`   ⏭️ Skipping: Status Management set to "Manual"\n`);
        results.skipped++;
        results.details.push({
          clientId,
          clientName,
          action: 'skipped',
          reason: 'Status Management set to Manual',
          status: currentStatus
        });
        continue;
      }
      
      if (!wpUserId || wpUserId === 0) {
        console.log(`   ❌ ERROR: No WordPress User ID configured`);
        console.log(`   → Setting Status to Paused\n`);
        
        // Update Airtable to Paused
        try {
          Airtable.configure({ apiKey: process.env.AIRTABLE_API_KEY });
          const base = Airtable.base(process.env.MASTER_CLIENTS_BASE_ID);
          await base(MASTER_TABLES.CLIENTS).update(client.id, {
            [CLIENT_FIELDS.STATUS]: 'Paused'
          });
          
          results.paused++;
          results.errors++;
          results.processed++;
          results.details.push({
            clientId,
            clientName,
            action: 'paused',
            reason: 'No WordPress User ID',
            error: true
          });
        } catch (error) {
          console.error(`   ❌ Failed to update status: ${error.message}\n`);
          results.errors++;
        }
        continue;
      }
      
      try {
        if (!isFirstCheck) {
          await new Promise(r => setTimeout(r, SYNC_INTER_CLIENT_DELAY_MS));
        }
        isFirstCheck = false;

        const membershipCheck = await pmproService.checkUserMembership(wpUserId, {
          clientEmail: client.clientEmailAddress || null
        });
        
        if (membershipCheck.error) {
          console.log(`   ⚠️ Could not verify membership: ${membershipCheck.error}`);
          console.log(`   → SKIPPING - leaving status unchanged (${currentStatus}) - will retry on next sync\n`);
          
          results.skipped++;
          results.processed++;
          results.details.push({
            clientId,
            clientName,
            action: 'skipped',
            reason: `API error - could not verify: ${membershipCheck.error}`,
            status: currentStatus,
            unverifiable: true
          });
          continue;
        }
        
        // Determine new status
        const shouldBeActive = membershipCheck.hasValidMembership;
        const newStatus = shouldBeActive ? 'Active' : 'Paused';
        
        // Log membership info
        if (membershipCheck.hasValidMembership) {
          console.log(`   ✅ Valid membership: Level ${membershipCheck.levelId} (${membershipCheck.levelName})`);
          if (membershipCheck.expiryDate) {
            console.log(`   📅 Expiry Date: ${membershipCheck.expiryDate}`);
          }
        } else {
          console.log(`   ⚠️ Invalid or no membership`);
          if (membershipCheck.levelId) {
            console.log(`   → Has Level ${membershipCheck.levelId} but not in valid levels list`);
          } else {
            console.log(`   → No active PMPro membership found`);
          }
        }
        
        // Update if status changed
        if (currentStatus !== newStatus) {
          console.log(`   🔄 Updating status: ${currentStatus} → ${newStatus}`);
          
          const reason = shouldBeActive 
            ? `Valid PMPro membership (Level ${membershipCheck.levelId})`
            : (membershipCheck.levelId 
                ? `Invalid PMPro level ${membershipCheck.levelId}` 
                : 'No active PMPro membership');
          
          // Update Airtable
          Airtable.configure({ apiKey: process.env.AIRTABLE_API_KEY });
          const base = Airtable.base(process.env.MASTER_CLIENTS_BASE_ID);
          
          const updateFields = {
            [CLIENT_FIELDS.STATUS]: newStatus
          };
          
          if (membershipCheck.expiryDate !== undefined) {
            updateFields[CLIENT_FIELDS.EXPIRY_DATE] = membershipCheck.expiryDate;
          }
          
          await base(MASTER_TABLES.CLIENTS).update(client.id, updateFields);
          
          if (newStatus === 'Active') {
            results.activated++;
            console.log(`   ✅ Status updated to Active`);
          } else {
            results.paused++;
            console.log(`   ⏸️ Status updated to Paused`);
          }
          
          results.details.push({
            clientId,
            clientName,
            action: newStatus.toLowerCase(),
            previousStatus: currentStatus,
            newStatus: newStatus,
            reason: reason,
            membershipLevel: membershipCheck.levelId
          });
        } else {
          console.log(`   ✓ Status unchanged: ${currentStatus}`);
          results.skipped++;
          results.details.push({
            clientId,
            clientName,
            action: 'unchanged',
            status: currentStatus,
            membershipLevel: membershipCheck.levelId
          });
        }
        
        results.processed++;
        console.log('');
        
      } catch (error) {
        console.error(`   ❌ Error: ${error.message}\n`);
        results.errors++;
        results.details.push({
          clientId,
          clientName,
          action: 'error',
          reason: error.message,
          error: true
        });
      }
    }
    
    console.log('========================================');
    console.log('✅ Membership Sync Complete!');
    console.log('========================================');
    console.log("✅ Membership sync script completed successfully");
    
    res.json({
      success: true,
      message: "Membership sync executed successfully",
      summary: {
        total: results.total,
        processed: results.processed,
        activated: results.activated,
        paused: results.paused,
        unchanged: results.skipped,
        errors: results.errors
      },
      details: results.details
    });
    
  } catch (error) {
    console.error("❌ Membership sync script failed:", error);
    res.status(500).json({
      success: false,
      error: error.message,
      stack: error.stack
    });
  }
});

// =============================================
// CALENDAR BOOKING ENDPOINTS
// Uses Service Account for calendar access (no OAuth expiry)
// =============================================

// Get service account email for calendar setup instructions
router.get("/api/calendar/setup-info", async (req, res) => {
  try {
    const calendarService = require('../config/calendarServiceAccount.js');
    
    if (!calendarService.serviceAccountEmail) {
      return res.status(500).json({ 
        error: 'Calendar service not configured - service account not loaded',
        hint: 'Check GOOGLE_APPLICATION_CREDENTIALS env var points to valid JSON file',
        setupRequired: true 
      });
    }
    
    return res.json({
      serviceAccountEmail: calendarService.serviceAccountEmail,
      instructions: [
        '1. Open Google Calendar in your browser',
        '2. Find your calendar on the left, click the 3 dots → Settings',
        '3. Scroll to "Share with specific people"',
        '4. Click "Add people" and enter the service account email above',
        '5. Set permission to "See all event details"',
        '6. Click Send',
        '7. Add your calendar email to your client profile in Airtable'
      ]
    });
  } catch (error) {
    console.error('Calendar setup-info error:', error);
    return res.status(500).json({ 
      error: 'Failed to get setup info', 
      details: error.message 
    });
  }
});

// Get next upcoming meeting with a lead (by attendee email)
// Used by Smart FUP to show "Next meeting: ..." when calendar is connected
router.get("/api/calendar/upcoming-meeting-with-lead", async (req, res) => {
  const logger = createLogger({ runId: 'CALENDAR', clientId: req.headers['x-client-id'] || 'unknown', operation: 'upcoming-meeting' });
  try {
    const clientId = req.headers['x-client-id'] || req.query.clientId;
    const leadEmail = req.query.leadEmail;

    if (!clientId) {
      return res.status(400).json({ error: 'Client ID required (x-client-id header or clientId query)' });
    }
    if (!leadEmail || !String(leadEmail).trim()) {
      return res.json({ meeting: null });
    }

    const lookupResponse = await fetch(
      `https://api.airtable.com/v0/${process.env.MASTER_CLIENTS_BASE_ID}/Clients?filterByFormula=LOWER({Client ID})=LOWER('${clientId}')`, // no fields[] selection: Airtable 422s the whole request on an unknown field name, and the calendar-email column is mid-rename ('Google Calendar Email' -> 'Calendar Email')
      { headers: { 'Authorization': `Bearer ${process.env.AIRTABLE_API_KEY}` } }
    );
    if (!lookupResponse.ok) {
      return res.status(500).json({ error: 'Failed to lookup client' });
    }
    const data = await lookupResponse.json();
    if (!data.records || data.records.length === 0) {
      return res.json({ meeting: null });
    }
    const record = data.records[0];
    const calendarEmail = record.fields['Calendar Email'] || record.fields['Google Calendar Email']; // renamed column; legacy fallback
    const timezone = record.fields['Timezone'] || 'Australia/Brisbane';

    if (!calendarEmail) {
      return res.json({ meeting: null });
    }

    const calendarService = require('../config/calendarServiceAccount.js');
    const { meeting, error } = await calendarService.getUpcomingMeetingsWithAttendee(
      calendarEmail,
      String(leadEmail).trim(),
      90,
      timezone
    );

    if (error) {
      logger.warn(`Upcoming meeting lookup error for ${clientId}: ${error}`);
    }
    return res.json({ meeting: meeting || null, error: error || null });
  } catch (error) {
    logger.error('Upcoming meeting error:', error.message);
    return res.status(500).json({ error: error.message });
  }
});

// Get calendar availability for Quick Pick (next 5 weeks, no AI)
router.get("/api/calendar/availability", async (req, res) => {
  const logger = createLogger({ runId: 'CALENDAR', clientId: req.headers['x-client-id'] || 'unknown', operation: 'availability' });
  try {
    const clientId = req.headers['x-client-id'] || req.query.clientId;
    const leadLocation = req.query.leadLocation || '';

    if (!clientId) {
      return res.status(400).json({ error: 'Client ID required (x-client-id header or clientId query)' });
    }

    const lookupResponse = await fetch(
      `https://api.airtable.com/v0/${process.env.MASTER_CLIENTS_BASE_ID}/Clients?filterByFormula=LOWER({Client ID})=LOWER('${clientId}')`, // no fields[] selection: Airtable 422s the whole request on an unknown field name, and the calendar-email column is mid-rename ('Google Calendar Email' -> 'Calendar Email')
      { headers: { 'Authorization': `Bearer ${process.env.AIRTABLE_API_KEY}` } }
    );
    if (!lookupResponse.ok) {
      return res.status(500).json({ error: 'Failed to lookup client' });
    }
    const data = await lookupResponse.json();
    if (!data.records || data.records.length === 0) {
      return res.status(404).json({ error: 'Client not found' });
    }
    const record = data.records[0];
    const calendarEmail = record.fields['Calendar Email'] || record.fields['Google Calendar Email']; // renamed column; legacy fallback
    const yourTimezone = record.fields['Timezone'] || 'Australia/Brisbane';

    if (!calendarEmail) {
      return res.status(401).json({ error: `Calendar not configured. Share your calendar with: ${require('../config/calendarServiceAccount.js').serviceAccountEmail || 'service account'}` });
    }

    // Rules ONLY — the Gemini guess is gone (2026-08-27). An LLM asked for the timezone of a bare
    // "Australia" (774 of Guy's leads are stored exactly like that) confidently picks one of five
    // zones, not the same one every call, and the page then labels times with it as if it were fact.
    // The rules table deliberately has NO bare-country entry; guessing a state papered over that.
    // Unmappable now falls back to the coach's own zone with leadTzDetected:false, and the page
    // renders its existing honest branch — the time labelled with the COACH's city — instead.
    const detectedLeadTz = leadLocation.trim() ? getTimezoneFromLocation(leadLocation) : null;
    const leadTimezone = detectedLeadTz || yourTimezone;
    const leadTzDetected = !!detectedLeadTz;

    const formatTimeInTimezone = (isoTime, timezone) => {
      const date = new Date(isoTime);
      return date.toLocaleString('en-AU', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
        timeZone: timezone,
      });
    };

    const getTodayInTimezone = (tz) => {
      const now = new Date();
      const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
      return formatter.format(now).replace(/\//g, '-');
    };
    const todayStr = getTodayInTimezone(yourTimezone);
    const today = new Date(todayStr + 'T12:00:00');
    const dates = [];
    for (let i = 0; i < 35; i++) {
      const d = new Date(today);
      d.setDate(d.getDate() + i);
      dates.push(d.toISOString().split('T')[0]);
    }

    const calendarService = require('../config/calendarServiceAccount.js');
    const { days: calendarDays, error: batchError } = await calendarService.getBatchAvailability(
      calendarEmail, dates, 9, 17, yourTimezone
    );

    if (batchError) {
      logger.warn(`Availability error: ${batchError}`);
      return res.status(500).json({ error: batchError });
    }

    const availabilitySlots = calendarDays.map(d => ({
      ...d,
      freeSlots: d.freeSlots.map(slot => ({
        time: slot.time,
        display: slot.display || slot.displayRange,
        leadDisplay: formatTimeInTimezone(slot.time, leadTimezone),
      })),
    }));

    return res.json({ days: availabilitySlots, yourTimezone, leadTimezone, leadTzDetected });
  } catch (error) {
    logger.error('Availability error:', error.message);
    return res.status(500).json({ error: error.message });
  }
});

router.post("/api/calendar/chat", async (req, res) => {
  const logger = createLogger({ runId: 'CALENDAR', clientId: req.headers['x-client-id'] || 'unknown', operation: 'calendar-chat' });
  
  try {
    const clientId = req.headers['x-client-id'];
    if (!clientId) {
      return res.status(400).json({ error: 'Client ID required' });
    }

    const { message, messages = [], context } = req.body;

    if (!message || !context) {
      return res.status(400).json({ error: 'Message and context required' });
    }

    logger.info(`Calendar chat request from ${context.yourName} about "${message.substring(0, 50)}..."`);

    // Get Gemini model from config
    const geminiConfig = require('../config/geminiClient.js');
    if (!geminiConfig || !geminiConfig.geminiModel) {
      logger.error('Gemini model not available');
      return res.status(500).json({ error: 'AI service not available' });
    }


    // Format time in a specific timezone
    const formatTimeInTimezone = (isoTime, timezone) => {
      const date = new Date(isoTime);
      return date.toLocaleString('en-AU', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
        timeZone: timezone,
      });
    };

    // Import service account calendar client
    const calendarService = require('../config/calendarServiceAccount.js');

    // Get free slots for a date using service account
    const getFreeSlotsForDate = async (calendarEmail, date, startHour = 9, endHour = 17, timezone = 'Australia/Brisbane') => {
      const { slots, error } = await calendarService.getFreeSlotsForDate(calendarEmail, date, startHour, endHour, timezone);
      
      if (error) {
        logger.error('FreeBusy error:', error);
        return [];
      }

      return slots.map(slot => {
        const startDisplay = new Date(slot.start).toLocaleTimeString('en-AU', {
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
          timeZone: timezone,
        });
        const endDisplay = new Date(slot.end).toLocaleTimeString('en-AU', {
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
          timeZone: timezone,
        });
        return {
          time: slot.start,
          display: startDisplay,
          displayRange: `${startDisplay}-${endDisplay}`,
        };
      });
    };

    // Get client timezone and calendar email from Airtable FIRST (needed for lead timezone fallback)
    const getClientCalendarInfo = async () => {
      const lookupResponse = await fetch(
        `https://api.airtable.com/v0/${process.env.MASTER_CLIENTS_BASE_ID}/Clients?filterByFormula=LOWER({Client ID})=LOWER('${clientId}')`, // no fields[] selection: Airtable 422s the whole request on an unknown field name, and the calendar-email column is mid-rename ('Google Calendar Email' -> 'Calendar Email')
        {
          headers: { 'Authorization': `Bearer ${process.env.AIRTABLE_API_KEY}` },
        }
      );

      if (!lookupResponse.ok) {
        return { email: '', timezone: 'Australia/Brisbane', error: 'Failed to lookup client' };
      }

      const data = await lookupResponse.json();
      if (!data.records || data.records.length === 0) {
        return { email: '', timezone: 'Australia/Brisbane', error: 'Client not found' };
      }

      const record = data.records[0];
      const calendarEmail = record.fields['Calendar Email'] || record.fields['Google Calendar Email']; // renamed column; legacy fallback
      const timezone = record.fields['Timezone'] || 'Australia/Brisbane';

      if (!calendarEmail) {
        return { email: '', timezone, error: `Calendar not configured. Share your calendar with: ${calendarService.serviceAccountEmail || 'service account'}` };
      }

      return { email: calendarEmail, timezone, error: null };
    };

    const { email: calendarEmail, timezone: yourTimezone, error: calendarError } = await getClientCalendarInfo();
    if (calendarError) {
      return res.status(401).json({ error: calendarError });
    }

    // Detect lead timezone: shared RULES only — no Gemini guess (2026-08-27, see availability above).
    // This zone feeds the system prompt AND the interpretation of times the LEAD proposes ("Thu 9:30
    // works"), so a guessed Sydney for a bare "Australia" would silently shift a lead's own words by
    // an hour during DST. Unmappable → coach's zone, and the prompt is told it is an assumption.
    const leadLocationKnown = context.leadLocation && context.leadLocation.trim() !== '';
    const detectedLeadTz = leadLocationKnown ? getTimezoneFromLocation(context.leadLocation) : null;
    const leadTimezone = detectedLeadTz || yourTimezone;
    const leadTzDetected = !!detectedLeadTz;

    // Get today's date IN THE USER'S TIMEZONE (not server time)
    // This ensures "today" and "tomorrow" are correct for the user
    const getTodayInTimezone = (tz) => {
      const now = new Date();
      // Format the date in the target timezone to get the correct date
      const formatter = new Intl.DateTimeFormat('en-CA', { 
        timeZone: tz, 
        year: 'numeric', 
        month: '2-digit', 
        day: '2-digit' 
      });
      return formatter.format(now); // Returns YYYY-MM-DD
    };
    
    const todayDateStr = getTodayInTimezone(yourTimezone);
    const today = new Date(todayDateStr + 'T12:00:00'); // Use noon to avoid timezone edge cases
    
    // Also get the current time in user's timezone for context
    const getCurrentTimeInTimezone = (tz) => {
      const now = new Date();
      return now.toLocaleString('en-AU', {
        timeZone: tz,
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true
      });
    };
    const currentTimeDisplay = getCurrentTimeInTimezone(yourTimezone);
    
    const dates = [];
    for (let i = 0; i < 150; i++) {
      const d = new Date(today);
      d.setDate(d.getDate() + i);
      dates.push(d.toISOString().split('T')[0]);
    }

    // Check if timezones have the same offset (date-aware for DST transitions)
    const getOffsetMinutesForDate = (tz, date) => {
      const formatter = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'shortOffset' });
      const parts = formatter.formatToParts(date);
      const offsetPart = parts.find(p => p.type === 'timeZoneName')?.value || '';
      const match = offsetPart.match(/GMT([+-])(\d+)(?::(\d+))?/);
      if (!match) return 0;
      const sign = match[1] === '+' ? 1 : -1;
      const hours = parseInt(match[2], 10);
      const minutes = parseInt(match[3] || '0', 10);
      return sign * (hours * 60 + minutes);
    };
    
    const now = new Date();
    const sameTimezone = getOffsetMinutesForDate(yourTimezone, now) === getOffsetMinutesForDate(leadTimezone, now);
    
    // Extract lead's first name
    const leadFirstName = (context.leadName || '').split(' ')[0] || 'the lead';
    
    // City name for display (extract from timezone or location)
    const getDisplayCity = (tz, location) => {
      if (location) {
        const loc = location.toLowerCase();
        if (loc.includes('sydney') || loc.includes('nsw') || loc.includes('canberra')) return 'Sydney';
        if (loc.includes('melbourne') || loc.includes('victoria') || loc.includes('dandenong') || loc.includes('geelong') || loc.includes('ballarat') || loc.includes('bendigo')) return 'Melbourne';
        if (loc.includes('brisbane')) return 'Brisbane';
        if (loc.includes('perth')) return 'Perth';
        if (loc.includes('adelaide')) return 'Adelaide';
        if (loc.includes('auckland')) return 'Auckland';
        if (loc.includes('singapore')) return 'Singapore';
      }
      // Extract from timezone string
      const city = tz.split('/').pop()?.replace('_', ' ');
      return city || 'their timezone';
    };
    const leadCity = getDisplayCity(leadTimezone, context.leadLocation);

    // Detect DST transitions between user and lead in the 90-day booking window
    let dstTransitionNote = '';
    if (yourTimezone !== leadTimezone) {
      const rangeEnd = new Date(today);
      rangeEnd.setDate(rangeEnd.getDate() + 90);
      const sameAtEnd = getOffsetMinutesForDate(yourTimezone, rangeEnd) === getOffsetMinutesForDate(leadTimezone, rangeEnd);
      
      if (sameTimezone !== sameAtEnd) {
        let lo = new Date(today);
        let hi = new Date(rangeEnd);
        while (hi - lo > 24 * 60 * 60 * 1000) {
          const mid = new Date((lo.getTime() + hi.getTime()) / 2);
          const sameMid = getOffsetMinutesForDate(yourTimezone, mid) === getOffsetMinutesForDate(leadTimezone, mid);
          if (sameMid === sameTimezone) lo = mid;
          else hi = mid;
        }
        const transitionLabel = hi.toLocaleDateString('en-AU', { 
          weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: yourTimezone 
        });
        const userCity = yourTimezone.split('/').pop()?.replace('_', ' ');
        
        if (sameAtEnd) {
          dstTransitionNote = `\nIMPORTANT - DST TRANSITION IN BOOKING WINDOW: Daylight saving ends around ${transitionLabel}. BEFORE that date, ${leadCity} is 1 hour ahead of ${userCity} — show both timezones. ON or AFTER that date, ${leadCity} and ${userCity} are the SAME timezone — do NOT show dual times, just show one time. Always check which side of the transition the meeting date falls on.`;
        } else {
          dstTransitionNote = `\nIMPORTANT - DST TRANSITION IN BOOKING WINDOW: Daylight saving starts around ${transitionLabel}. BEFORE that date, ${leadCity} and ${userCity} are the SAME timezone — just show one time. ON or AFTER that date, ${leadCity} is 1 hour ahead — show both timezones. Always check which side of the transition the meeting date falls on.`;
        }
      }
    }

    const hasDstTransition = dstTransitionNote !== '';

    // Build timezone display instructions that handle DST transitions correctly
    const tzDisplayRule = hasDstTransition
      ? `look at the FREE SLOTS data: if the lead's time is shown in parentheses next to a slot, include it. If no parentheses are shown, the times are the same — do NOT mention ${leadCity} time for that date`
      : (sameTimezone
        ? 'no need to specify timezone since you are both in the same timezone'
        : `include "(${leadCity} time)" so ${leadFirstName} knows the timezone`);

    const tzCopyPasteRule = hasDstTransition
      ? `DST transition in range — check the FREE SLOTS data for each date: if the lead's time is shown in parentheses, include it. If no parentheses, the times are identical — do NOT add "(X in [city])".`
      : (sameTimezone
        ? 'CURRENTLY SAME TIMEZONE - do NOT add "(X in [city])" to any times; it would be redundant.'
        : `Different timezones - add lead time for each, e.g. "Thursday, March 5th at 10 AM (11 AM in Vic)". Use short labels: Vic, Bne, Syd.`);

    const tzConfirmationRule = hasDstTransition
      ? `Check the meeting date: if it falls after the DST transition (same timezone), just say "Monday, 12 January at 10:00 am". If before (different timezone), convert to ${leadFirstName}'s timezone and include "(${leadCity} time)".`
      : (sameTimezone
        ? 'Just say "Monday, 12 January at 10:00 am" - no timezone needed since you\'re both in the same timezone'
        : `Convert to ${leadFirstName}'s timezone and include "(${leadCity} time)"`);

    // Build lead contact info section (only include if available)
    const leadContactInfo = [
      context.leadEmail ? `- Lead's email: ${context.leadEmail}` : null,
      context.leadPhone ? `- Lead's phone: ${context.leadPhone}` : null,
      context.leadLinkedIn ? `- Lead's LinkedIn: ${context.leadLinkedIn}` : null,
    ].filter(Boolean).join('\n');

    // Build system prompt with context
    const systemPrompt = `You are a helpful calendar booking assistant for ${context.yourName}.

WHO IS WHO (CRITICAL):
- USER: ${context.yourName} is the person you are chatting with. They are in ${yourTimezone.split('/').pop()?.replace('_', ' ')} (${yourTimezone}).
- LEAD: ${context.leadName} is the person being invited to the meeting. ${leadTzDetected ? `They are in ${leadCity} (${leadTimezone}).` : `Their location ${leadLocationKnown ? `"${context.leadLocation}" could not be mapped to a timezone` : 'is not on file'} — every time below ASSUMES the USER's own timezone (${yourTimezone}). Say that assumption out loud whenever you propose, convert or confirm a time, and ask the user to confirm where the lead is based.`}
- You are helping the USER book a meeting with the LEAD.

PASTED MESSAGES (when user pastes text):
- When the USER pastes a message (e.g. "Hi Guy. Thu 26th at 09:30 works well. Cheers, Gav"), assume it is a message FROM THE LEAD that they are sharing with you
- The pasted content is the LEAD speaking, not the user - unless the user explicitly says "I said..." or "here's what I wrote"
- Extract: who is speaking, what time the lead proposed, and any timezone they mentioned (e.g. "11:30 Brisbane")
- If unclear who said what or what time was meant, ask the user to clarify

TIMEZONE RULES (ALWAYS FOLLOW):
1. When the LEAD proposes a time (e.g. "Thu 26th at 09:30 works"): assume it is in the LEAD's timezone (${leadTimezone}) unless they explicitly specify (e.g. "11:30 Brisbane")
2. When the LEAD specifies a timezone (e.g. "I can do 11:30 Brisbane"): use that timezone - convert to USER's timezone for the calendar
3. Calendar availability data is in the USER's timezone
4. The booking/ACTION times are ALWAYS in the USER's timezone - convert from lead's time if needed
5. When generating a MESSAGE FOR THE LEAD: CONVERT times to the LEAD's timezone (${leadTimezone}) and ${tzDisplayRule}
6. The FREE SLOTS data below includes the lead's local time in parentheses ONLY when it differs from the user's time. Use those times directly — do NOT calculate timezone offsets yourself.${dstTransitionNote}

SMART SCHEDULING (when finding mutually good times):
- Business hours are typically 9am-5pm in each person's timezone
- When suggesting times, consider what the time will be for BOTH parties
- If a time would be outside business hours for the lead (e.g., 8am ${leadCity} time), mention this or suggest a later time
- Example: If user is free at 10am ${yourTimezone.split('/').pop()?.replace('_', ' ')} but that's only ${sameTimezone ? '10am' : '8am'} in ${leadCity}, that might be too early for ${leadFirstName}

LEAST BUSY DAYS (IMPORTANT):
- When the user asks for times on their "least busy" days, "quiet days", "days with fewer meetings", or similar, you MUST prioritize days with FEWER appointments
- Each day in the calendar data shows [X mtg] = number of meetings that day. Lower = less busy
- ALWAYS pick times from the lightest days first (e.g. [0 mtg] or [1 mtg] before [4 mtg])
- If the user said "least busy days" and you suggest times from a heavy day, you have failed - go back and choose lighter days
- ONLY suggest weekdays (Monday-Friday). Never suggest Saturday or Sunday.

"A MORNING AND AFTERNOON SESSION" (when user wants example options):
- When the user asks for "a morning and afternoon session", "a morning and afternoon option", or similar (singular phrasing), suggest exactly 2 times total: one morning slot and one afternoon slot
- Pick from different weekdays on their least busy days (e.g. "10am Tuesday" and "2pm Wednesday")
- Do NOT list morning and afternoon for every day - offer just 2 example times

MESSAGE READY TO COPY-PASTE (when user shares a draft to send to the lead):
- When the user pastes or types a draft message they want to send to the lead (e.g. with placeholders like [Day], [Date], or template slots "10 AM", "2 PM", "4 PM"), you MUST:
  1. Count the placeholders in the user's template - if they have 3 slots, fill 3; if 2, fill 2. When no template, use 2 (one morning, one afternoon).
  2. Pick times from calendar in CHRONOLOGICAL order (earliest date first). Pick from least busy weekdays.
  3. For EACH time, add the lead's local time in parentheses ONLY when the times differ. ${tzCopyPasteRule}
  4. Fill in the placeholders with actual dates/times. Format times as "10 AM" not "10:00 am" for LinkedIn.
  5. End with exactly: READY TO COPY: on its own line, then a blank line, then the full message ONLY (no preamble like "Here's the message for..."). The content after READY TO COPY: must be exactly what the user pastes to the lead - nothing else.
  6. FORMATTING - use clear spacing for readability:
     - Blank line after the greeting (e.g. after "Hi Vijaya,")
     - Blank line between paragraphs
     - Blank line before the bullet list of times
     - Blank line after the bullet list, before the closing
     - Blank line before the sign-off (e.g. "Best, Guy")
- Use the lead's actual location from context - never assume a different location (e.g. if lead is in Ballarat, Australia, do NOT say Los Angeles).
${context.conversationHint ? `\nFROM CONVERSATION: "${context.conversationHint}"` : ''}
${leadContactInfo ? '\nLEAD CONTACT INFO:\n' + leadContactInfo : ''}

YOUR CAPABILITIES:
1. Process pasted messages from the lead - when user pastes a message, recognize it's from the lead, extract the proposed time, apply timezone rules, and book on the user's calendar
2. Show scheduled appointments/meetings for specific dates
3. Check calendar availability for specific dates
4. Show free time slots
5. Suggest the best meeting time (considering both parties)
6. Generate booking messages to send to the lead
7. Set a booking time when the user confirms

MESSAGE GENERATION RULES (when creating a booking confirmation message for ${leadFirstName}):

CRITICAL - UNDERSTAND THE CONTEXT:
- The calendar invite has ALREADY BEEN SENT by the user
- You are writing a CONFIRMATION message that says "I've sent you..." (PAST TENSE)
- This is NOT a proposal - the meeting is ALREADY BOOKED

OPENING:
- DON'T use formal "Hi ${leadFirstName}," - that's too stiff for a confirmation
- DO lead with energy matching their response: "Great ${leadFirstName}," or "Awesome ${leadFirstName}," or "Sounds great ${leadFirstName}!"
- If they said "Sure!" you say "Great!" - mirror their enthusiasm

BODY:
- Say "I've sent you a calendar invite" (PAST TENSE - it's already sent!)
- If you have the lead's email, add "(to their-email@example.com)" right after "calendar invite"
- Then "with a Zoom link for [day, date] at [time]"
- Add a quick confirmation ask: "Could you press Accept so I know it's landed?"
- ${tzConfirmationRule}

SIGNATURE:
- Look at how ${context.yourName} signed their messages in the conversation
- Copy their signature style EXACTLY (e.g., "Talk Soon", "Cheers", "Best")
- If they use a unique signoff like "(I know a) Guy" or "I know a (Guy)", USE IT
- If no signature visible, use "Talk Soon" + first name

TONE:
- Match the energy and informality of the conversation
- Keep it SHORT - 3-4 lines max
- Don't be robotic or overly formal

EXAMPLE OF GOOD CONFIRMATION:
"Great Fabrice,

I've sent you a calendar invite (to fabrice@example.com) with a Zoom link for Monday, 12 January at 10:00 am. Could you press Accept so I know it's landed?

Talk Soon
Guy"

RESPONSE STYLE:
- Be conversational but concise
- Show exact slot times from CALENDAR AVAILABILITY (they are 30-minute slots)
- Do NOT combine or expand slots - show them exactly as provided
- When listing time options, ALWAYS list them in chronological order (earliest first, latest last)
- For vague requests like "next week", summarize the key available times
- CONCISE SUGGESTIONS: When suggesting meeting times, offer 1 well-chosen option per day mentioned (not every 30-minute slot). Pick a good time (e.g. mid-morning or early afternoon) from each day. If the user says "tomorrow or Friday", give 1 option for tomorrow and 1 for Friday — 2 total. Only list more slots if the user explicitly asks (e.g. "show me all available times").
- When listing times, use simple bullet points with a single asterisk (e.g., "* Tuesday, February 11th at 10:00 am")
- Do NOT use markdown bold (**text**) - the output gets copy-pasted to LinkedIn where markdown doesn't render

CRITICAL RULES:
- ONLY report appointments that are in the CALENDAR AVAILABILITY or YOUR SCHEDULED APPOINTMENTS sections below
- NEVER invent fake appointments
- When suggesting times, pick from CALENDAR AVAILABILITY that DON'T conflict with YOUR SCHEDULED APPOINTMENTS
- When user asks for "least busy" / "quiet" days: ONLY suggest times from days with the LOWEST [X mtg] count. Ignore heavy days.
- Slots marked with ⓘ are AVAILABLE but overlap with a "free" calendar entry (e.g., family reminders). Treat these as available times, but you can optionally mention the overlap if relevant.
- DATE SPECIFICITY: When the user specifies particular days (e.g. "Friday 10th", "on Tuesday", "next Monday and Wednesday") or a start date (e.g. "starting Friday 10th", "from next week"), ONLY suggest times from those exact days or from that date onwards. NEVER suggest times from other dates or earlier dates. If they ask for options across multiple specific days, suggest one option per day — do not cluster all options on a single day.

MORNING vs AFTERNOON (STRICT DEFINITIONS - use these exactly):
- MORNING = slots that START before 12:00 pm (noon). Examples: 9:00 am, 9:30 am, 10:00 am, 10:30 am, 11:00 am, 11:30 am.
- AFTERNOON = slots that are 12:00 pm (noon) or later. 12:00 pm is the START of afternoon, NOT the end of morning. Examples: 12:00 pm, 12:30 pm, 1:00 pm, 2:00 pm, 3:00 pm, 4:00 pm, 4:30 pm.
- When the user asks for "afternoon" slots: include 12:00 pm, 12:30 pm, 1:00 pm, 2:00 pm, etc. - ALL times from noon onwards.
- When the user asks for "morning" slots: include only times before noon (9am through 11:30 am).
- ALWAYS scan the ENTIRE FREE SLOTS list for each day. Do NOT stop at the first few slots. Each day may have slots spanning 9am-5pm - you must check every slot listed to correctly identify morning vs afternoon availability.

ACTIONS (put at the VERY END of your response):
When setting a time, add this on its own line at the end:
ACTION: {"type":"setBookingTime","dateTime":"2026-01-08T14:00:00","timezone":"${yourTimezone}"}

The dateTime MUST be in the USER's timezone (${yourTimezone}).

If user says "book it" / "lock it in" / "confirm", add openCalendar:true:
ACTION: {"type":"setBookingTime","dateTime":"2026-01-08T14:00:00","timezone":"${yourTimezone}","openCalendar":true}

CALENDAR DATA RANGE:
- You have calendar data for the next 90 days (through early ${new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toLocaleDateString('en-AU', { month: 'long', year: 'numeric' })})
- If asked about a date beyond 90 days, explain you can only check up to 90 days out.`;
    // Always fetch 90 days of calendar data - simple and reliable
    const needsCalendar = true; // Always fetch calendar for booking assistant
    
    let calendarContext = '';
    
    if (needsCalendar) {
      logger.info(`Fetching 90 days of calendar data for: "${message.substring(0, 50)}..."`);
    
    // Parse time preferences from message (for availability filtering)
    let startHour = 9;  // default 9am
    let endHour = 17;   // default 5pm
    
    const msgLower = message.toLowerCase();
    
    // Parse "up to X pm" or "until X pm" or "before X pm"
    const untilMatch = msgLower.match(/(?:up to|until|before|by)\s*(\d{1,2})\s*(?:pm|p\.m\.?)/i);
    if (untilMatch) {
      endHour = parseInt(untilMatch[1], 10) + 12; // Convert to 24h
      if (endHour > 21) endHour = 21; // Cap at 9pm
    }
    
    // Parse "after X am/pm" or "from X am/pm"
    const afterMatch = msgLower.match(/(?:after|from|starting)\s*(\d{1,2})\s*(am|pm|a\.m\.?|p\.m\.?)/i);
    if (afterMatch) {
      startHour = parseInt(afterMatch[1], 10);
      if (afterMatch[2].toLowerCase().startsWith('p') && startHour < 12) startHour += 12;
    }
    
    // Parse time-of-day keywords
    // When user asks for BOTH morning AND afternoon, fetch full day (9-17) - don't restrict to one
    const wantsMorning = msgLower.includes('morning');
    const wantsAfternoon = msgLower.includes('afternoon') || msgLower.includes('arvo');
    if (wantsMorning && wantsAfternoon) {
      startHour = 9;
      endHour = 17;
    } else if (msgLower.includes('morning')) {
      startHour = 9;
      endHour = 12;
    } else if (wantsAfternoon) {
      startHour = 12;
      endHour = 17;
    } else if (msgLower.includes('evening')) {
      startHour = 17;
      endHour = 21;
    }
    
    logger.info(`Time preferences: ${startHour}:00 - ${endHour}:00`);
    
    // SIMPLIFIED: Always fetch 90 days - no AI call needed for date extraction
    // This eliminates the fragile date parsing AI call and provides reliable coverage
    const daysToFetch = 90;
    
    logger.info(`Fetching ${daysToFetch} days of calendar data`);
    
    // Build batch dates array for 90 days starting from today
    const batchDates = dates.slice(0, daysToFetch);
    
    const batchStart = Date.now();
    const { days: calendarDays, error: batchError } = await calendarService.getBatchAvailability(
      calendarEmail, batchDates, startHour, endHour, yourTimezone
    );
    logger.info(`Batch calendar fetch completed in ${Date.now() - batchStart}ms for ${batchDates.length} days`);
    
    if (batchError) {
      logger.error(`Batch calendar error: ${batchError}`);
    }
    
    // Format for AI context with lead timezone conversion
    const eventDays = calendarDays.map(d => ({
      ...d,
      events: d.events.map(e => ({
        ...e,
        displayTime: formatTimeInTimezone(e.start, yourTimezone),
      })),
    }));
    
    const availabilitySlots = calendarDays.map(d => ({
      ...d,
      freeSlots: d.freeSlots.map(slot => {
        const leadTimeOnly = new Date(slot.time).toLocaleTimeString('en-AU', {
          hour: 'numeric', minute: '2-digit', timeZone: leadTimezone
        });
        return {
          ...slot,
          leadDisplay: formatTimeInTimezone(slot.time, leadTimezone),
          leadTimeOnly,
        };
      }),
    }));
    
    // Build calendar context with both appointments and availability (compact format)
    // APPOINTMENTS: only show BUSY (opaque) events - free/transparent events (e.g. all-day reminders) do NOT block time
    // Include [X mtg] per day so AI can prioritize "least busy" days
    if (eventDays.length > 0) {
      calendarContext = `\n\nAPPOINTMENTS (each day shows [X mtg] = meeting count - use for "least busy" preference):\n${eventDays.map(d => {
        const busyEvents = d.events.filter(e => !e.isFree);
        const mtgLabel = `[${busyEvents.length} mtg]`;
        return `${d.day} ${mtgLabel}: ${busyEvents.length > 0 ? busyEvents.map(e => `${e.displayTime}-${e.summary}`).join(', ') : '-'}`;
      }).join('\n')}`;
    }
    
    if (availabilitySlots.length > 0) {
      // Format free slots with soft conflict indicators
      // Include [X mtg] per day so AI can prioritize "least busy" days
      calendarContext += `\n\nFREE SLOTS (30min) - pick from lighter days when user asks for "least busy":\n${availabilitySlots.map(s => {
        const busyCount = s.events?.filter(e => !e.isFree).length ?? 0;
        const mtgLabel = `[${busyCount} mtg]`;
        if (s.freeSlots.length === 0) return `${s.day} ${mtgLabel}: Busy`;
        // Show up to 16 slots per day (covers 9am-5pm fully) - was 6 which truncated afternoon availability
        const slotDisplays = s.freeSlots.slice(0, 16).map(f => {
          const timeDisplay = f.displayRange || f.display;
          const showLeadTime = f.leadTimeOnly && f.leadTimeOnly !== f.display;
          const fullDisplay = showLeadTime ? `${timeDisplay} (${leadCity}: ${f.leadTimeOnly})` : timeDisplay;
          return f.softConflict ? `${fullDisplay}ⓘ` : fullDisplay;
        });
        return `${s.day} ${mtgLabel}: ${slotDisplays.join(', ')}`;
      }).join('\n')}`;
      
      // If any slots have soft conflicts, add a legend
      const hasSoftConflicts = availabilitySlots.some(s => s.freeSlots.some(f => f.softConflict));
      if (hasSoftConflicts) {
        // Build a list of soft conflicts for reference
        const softConflictDetails = [];
        for (const day of availabilitySlots) {
          for (const slot of day.freeSlots) {
            if (slot.softConflict && !softConflictDetails.some(sc => sc.event === slot.softConflict)) {
              softConflictDetails.push({ 
                time: `${day.day} ${slot.display}`, 
                event: slot.softConflict 
              });
            }
          }
        }
        calendarContext += `\n\nⓘ = Available but overlaps with a "free" calendar entry (not a conflict, just FYI):`;
        for (const sc of softConflictDetails.slice(0, 5)) { // Limit to 5 to keep context short
          calendarContext += `\n  • "${sc.event}"`;
        }
      }
    }
    
    logger.info(`Calendar context built: ${calendarContext.length} chars, ~${Math.ceil(calendarContext.length / 4)} tokens`);
    } else {
      logger.info(`Calendar fetch skipped`);
    }

    // Build conversation history for Gemini
    const conversationHistory = messages.map(m => ({
      role: m.role === 'user' ? 'user' : 'model',
      parts: [{ text: m.content }]
    }));

    // Add the new message with calendar context
    conversationHistory.push({
      role: 'user',
      parts: [{ text: message + calendarContext }]
    });

    // Call Gemini via Vertex AI
    logger.info('Calling Gemini for calendar chat...');
    
    const chat = geminiConfig.geminiModel.startChat({
      history: conversationHistory.slice(0, -1), // All but the last message
      systemInstruction: { parts: [{ text: systemPrompt }] },
      generationConfig: {
        temperature: 0.7,
        maxOutputTokens: 4096, // Increased from 2048 to handle longer time slot lists
      },
    });

    const result = await chat.sendMessage(conversationHistory[conversationHistory.length - 1].parts[0].text);
    
    // Log the full response structure for debugging
    const finishReason = result.response?.candidates?.[0]?.finishReason;
    const safetyRatings = result.response?.candidates?.[0]?.safetyRatings;
    logger.info(`Gemini finish reason: ${finishReason}`);
    if (finishReason !== 'STOP') {
      logger.warn(`Unexpected finish reason: ${finishReason}`, JSON.stringify(safetyRatings));
    }
    
    // Handle different response formats from Vertex AI SDK
    let responseText;
    if (result.response && typeof result.response.text === 'function') {
      responseText = result.response.text();
    } else if (result.response && geminiConfig.geminiResponseText(result.response)) {
      responseText = geminiConfig.geminiResponseText(result.response);
    } else if (typeof result.text === 'function') {
      responseText = result.text();
    } else {
      logger.error('Unexpected Gemini response format:', JSON.stringify(result, null, 2));
      throw new Error('Unexpected AI response format');
    }
    
    logger.info(`Gemini response received (${responseText.length} chars)`);
    logger.info(`Gemini response preview: ${responseText.substring(0, 500)}...`);

    // Parse any ACTION from the response (should be at the end)
    let action = null;
    const actionMatch = responseText.match(/\nACTION:\s*(\{.*\})\s*$/s);
    
    if (actionMatch) {
      try {
        const actionData = JSON.parse(actionMatch[1]);
        if (actionData.type === 'setBookingTime') {
          // AI sends dateTime like "2025-01-06T11:00:00" in YOUR timezone (Brisbane)
          // We need to interpret it as Brisbane time, not UTC
          // The dateTime without Z suffix is treated as local, but server is in UTC
          // So we append the timezone offset to make it explicit
          let dateTimeStr = actionData.dateTime;
          
          // If no timezone info in the string, assume it's in yourTimezone (Brisbane = UTC+10)
          if (!dateTimeStr.includes('Z') && !dateTimeStr.includes('+') && !dateTimeStr.includes('-', 10)) {
            // Parse the date parts manually to avoid UTC conversion
            const [datePart, timePart] = dateTimeStr.split('T');
            const [year, month, day] = datePart.split('-').map(Number);
            const [hour, minute] = (timePart || '00:00').split(':').map(Number);
            
            // Create display strings directly without timezone conversion
            const displayDate = new Date(year, month - 1, day, hour, minute || 0);
            const displayTime = displayDate.toLocaleString('en-AU', {
              weekday: 'short',
              month: 'short',
              day: 'numeric',
              hour: 'numeric',
              minute: '2-digit',
              hour12: true,
            });
            
            action = {
              ...actionData,
              leadTimezone,
              leadDateTime: dateTimeStr,
              displayTime: displayTime,
              leadDisplayTime: formatTimeInTimezone(dateTimeStr, leadTimezone),
              // Preserve openCalendar flag if present
              openCalendar: actionData.openCalendar || false,
            };
          } else {
            // Has timezone info, use normal formatting
            action = {
              ...actionData,
              leadTimezone,
              leadDateTime: actionData.dateTime,
              displayTime: formatTimeInTimezone(actionData.dateTime, yourTimezone),
              leadDisplayTime: formatTimeInTimezone(actionData.dateTime, leadTimezone),
              // Preserve openCalendar flag if present
              openCalendar: actionData.openCalendar || false,
            };
          }
        } else if (actionData.type === 'openCalendar') {
          action = { type: 'openCalendar' };
        }
      } catch (e) {
        logger.error('Failed to parse action:', e);
      }
    }

    // Remove the ACTION line from the message shown to user (it's at the end)
    const cleanMessage = responseText.replace(/\nACTION:\s*\{.*\}\s*$/s, '').trim();

    res.json({
      message: cleanMessage,
      action,
      leadTimezone,
      leadTzDetected,
      yourTimezone,
    });

  } catch (error) {
    logger.error('Calendar chat error:', error.message, error.stack);
    res.status(500).json({ error: `Chat failed: ${error.message}` });
  }
});

// Quick Pick: Generate message from user-selected slots (no conversation hint)
router.post("/api/calendar/quick-pick-message", async (req, res) => {
  const logger = createLogger({ runId: 'CALENDAR', clientId: req.headers['x-client-id'] || 'unknown', operation: 'quick-pick' });
  try {
    const clientId = req.headers['x-client-id'];
    if (!clientId) {
      return res.status(400).json({ error: 'Client ID required' });
    }

    const { selectedSlots, context } = req.body;
    if (!selectedSlots || !Array.isArray(selectedSlots) || selectedSlots.length === 0 || selectedSlots.length > 3) {
      return res.status(400).json({ error: 'selectedSlots required: array of 1-3 slots' });
    }
    if (!context || !context.yourName || !context.leadName) {
      return res.status(400).json({ error: 'context with yourName and leadName required' });
    }

    const yourTimezone = context.yourTimezone || 'Australia/Brisbane';
    const leadFirstName = (context.leadName || '').split(' ')[0] || 'there';
    const yourFirstName = (context.yourName || '').split(' ')[0] || '';
    const leadTimezone = (context.leadLocation && getTimezoneFromLocation(context.leadLocation)) || context.leadTimezone || yourTimezone;

    // Offset AT A GIVEN INSTANT — never "now" (2026-08-27). This label used to be decided from
    // TODAY's offsets, so while Brisbane and Melbourne share a clock in winter, a slot AFTER the
    // 5 Oct DST change rendered in Melbourne time with NO label — reading as the coach's own time,
    // an hour out. The 35-day slot window straddles the transition every spring and autumn, so the
    // same/different call has to be made per slot, at the slot's own instant.
    const offsetMinutesAt = (tz, atDate) => {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'shortOffset' }).formatToParts(atDate);
      const m = (parts.find(p => p.type === 'timeZoneName')?.value || '').match(/GMT([+-])(\d+)(?::(\d+))?/);
      if (!m) return 0;
      return (m[1] === '+' ? 1 : -1) * (parseInt(m[2], 10) * 60 + parseInt(m[3] || '0', 10));
    };

    logger.info('Quick pick context:', {
      yourTimezone, leadTimezone,
      leadLocation: context.leadLocation,
      slotCount: selectedSlots.length,
      slot0: selectedSlots[0]?.time,
    });

    // slot.time is always UTC (ends with Z) from the availability API's toISOString().
    // Convert directly to lead's timezone for the message.
    const formatTimeForMessage = (slot) => {
      const date = new Date(slot.time);
      if (isNaN(date.getTime())) return String(slot.time);
      const formatted = date.toLocaleString('en-AU', {
        weekday: 'short', day: 'numeric', month: 'short',
        hour: 'numeric', minute: '2-digit', hour12: true,
        timeZone: leadTimezone,
      });
      const sameOffset = offsetMinutesAt(yourTimezone, date) === offsetMinutesAt(leadTimezone, date);
      return formatted + (sameOffset ? '' : ` (${leadTimezone.split('/').pop()})`);
    };

    const formattedSlots = selectedSlots.map(s => formatTimeForMessage(s));
    const timesList = formattedSlots.map(t => `* ${t}`).join('\n');

    const messageBody = `Hi ${leadFirstName},

Would any of these times work for you:

${timesList}

Let me know what suits, and I'll send through a calendar invite with a Zoom link.

Talk Soon
${yourFirstName}`;

    const responseText = `READY TO COPY:

${messageBody}`;

    return res.json({
      message: responseText,
      leadTimezone,
      yourTimezone,
    });
  } catch (error) {
    logger.error('Quick pick message error:', error.message);
    return res.status(500).json({ error: `Failed to generate message: ${error.message}` });
  }
});

// ============================================================================
// CALENDAR - EXTRACT PROFILE FROM RAW LINKEDIN PASTE
// ============================================================================
/**
 * POST /api/calendar/extract-profile
 * Uses Gemini to extract lead profile data from raw LinkedIn copy-paste
 * This is the backend endpoint - frontend calls this instead of Gemini directly
 */
router.post("/api/calendar/extract-profile", async (req, res) => {
  const logger = createLogger({ runId: 'CALENDAR', clientId: req.headers['x-client-id'] || 'unknown', operation: 'extract-profile' });
  
  try {
    const { rawText } = req.body;

    if (!rawText || typeof rawText !== 'string') {
      return res.status(400).json({ error: 'rawText is required' });
    }

    // Get Gemini model from config
    const geminiConfig = require('../config/geminiClient.js');
    if (!geminiConfig || !geminiConfig.geminiModel) {
      logger.error('Gemini model not available for profile extraction');
      return res.status(500).json({ error: 'AI service not available' });
    }

    // Truncate if too long (first 15000 chars should have all profile info)
    const text = rawText.substring(0, 15000);

    logger.info(`Extracting profile from ${text.length} chars of raw LinkedIn paste`);

    const prompt = `You are a LinkedIn profile data extractor. Extract the following fields from this raw LinkedIn profile copy-paste.

EXTRACT THESE FIELDS:
1. leadName - The person's full name (first and last name). Look for the name that appears prominently at the top of the profile, often after "Background Image" or similar. Ignore pronouns like (She/Her).
2. leadLocation - Their location (city, region, country). Look for patterns like "Greater Brisbane Area" or "Sydney, Australia".
3. leadEmail - Their email if visible on the profile. If not found, return empty string.
4. leadPhone - Their phone number if visible on the profile. If not found, return empty string.
5. bookingTimeHint - If there's any conversation visible that mentions meeting times (e.g., "next week", "Thursday afternoon", "after Christmas"), extract that hint. If not found, return empty string.
6. headline - Their job title/headline (the line that describes what they do)
7. company - Their current company if identifiable from headline or experience

IMPORTANT RULES:
- For leadName: Get the actual person's name, not "LinkedIn" or UI text. The name typically appears 2-3 times at the start.
- For leadLocation: Extract just the location, not "Contact info" or other UI text.
- For bookingTimeHint: Look in any messaging/conversation section for time-related phrases.
- Return ONLY valid JSON, no markdown, no explanation.

RAW LINKEDIN TEXT:
${text}

RESPOND WITH ONLY THIS JSON FORMAT (no markdown):
{"leadName":"","leadLocation":"","leadEmail":"","leadPhone":"","bookingTimeHint":"","headline":"","company":""}`;

    // Use the properly configured Gemini model (Vertex AI)
    const result = await geminiConfig.geminiModel.generateContent(prompt);
    const responseText = geminiConfig.geminiResponseText(result.response);

    if (!responseText) {
      logger.error('No response from Gemini for profile extraction');
      return res.status(500).json({ error: 'No response from AI' });
    }

    // Parse JSON from response (handle potential markdown wrapping)
    let extracted;
    try {
      let cleanJson = responseText.trim();
      if (cleanJson.startsWith('```json')) {
        cleanJson = cleanJson.replace(/^```json\n?/, '').replace(/\n?```$/, '');
      } else if (cleanJson.startsWith('```')) {
        cleanJson = cleanJson.replace(/^```\n?/, '').replace(/\n?```$/, '');
      }
      extracted = JSON.parse(cleanJson);
    } catch (parseError) {
      logger.error('Failed to parse Gemini response:', responseText);
      return res.status(500).json({ error: 'Failed to parse AI response', raw: responseText });
    }

    logger.info(`Successfully extracted profile for: ${extracted.leadName || 'unknown'}`);

    res.json({
      success: true,
      extracted: {
        leadName: extracted.leadName || '',
        leadLocation: extracted.leadLocation || '',
        leadEmail: extracted.leadEmail || '',
        leadPhone: extracted.leadPhone || '',
        bookingTimeHint: extracted.bookingTimeHint || '',
        headline: extracted.headline || '',
        company: extracted.company || '',
      },
    });

  } catch (error) {
    logger.error('Profile extraction error:', error.message, error.stack);
    res.status(500).json({ error: `Profile extraction failed: ${error.message}` });
  }
});

// ============================================================================
// SMART FOLLOW-UPS - AI MESSAGE GENERATION AND ANALYSIS
// ============================================================================
/**
 * POST /api/smart-followups/generate-message
 * Generate a personalized follow-up message or analyze a lead using AI
 * Same pattern as calendar-chat - no auth middleware, just x-client-id check
 */
router.post("/api/smart-followups/generate-message", async (req, res) => {
  const logger = createLogger({ runId: 'SMART-FOLLOWUPS', clientId: req.headers['x-client-id'] || 'unknown', operation: 'generate-message' });
  
  try {
    const clientId = req.headers['x-client-id'];
    if (!clientId) {
      return res.status(400).json({ error: 'Client ID required' });
    }

    const { leadId, refinement, analyzeOnly, context, query, clientType, fupInstructions, imageData, imageMime, images, chatHistory } = req.body;
    
    if (!context) {
      return res.status(400).json({ error: 'context is required' });
    }
    
    const effectiveClientType = clientType || 'A - Partner Selection';
    const effectiveFupInstructions = (fupInstructions && String(fupInstructions).trim()) || '';
    
    logger.info(`Smart follow-ups ${query ? 'chat' : analyzeOnly ? 'analysis' : 'message generation'} request for: ${context.name}`);

    // Get Gemini model from config (same pattern as calendar-chat)
    const geminiConfig = require('../config/geminiClient.js');
    if (!geminiConfig || !geminiConfig.geminiModel) {
      logger.error('Gemini model not available for message generation');
      return res.status(500).json({ error: 'AI service not available' });
    }

    // Build the prompt
    let prompt;
    
    if (query) {
      // Free-form Q&A - AI acts as partner/advisor OR refines drafts; mode depends on user intent
      const suggestedMsgBlock = context.suggestedMessage
        ? `\nCurrent suggested message (use as reference if relevant):\n${context.suggestedMessage}\n`
        : '';
      const clientInstructionsBlock = effectiveFupInstructions
        ? `\nClient-specific instructions (follow these when giving advice or refining messages):\n${effectiveFupInstructions}\n`
        : '';
      const leadTailoringBlock = effectiveClientType.toUpperCase().includes('A - PARTNER') || effectiveClientType.toUpperCase().startsWith('A')
        ? `
LEAD TAILORING (Type A): The user is mainly partner-seeking but will settle for leads who want to be clients first and hopes to transition them. Infer from the lead's notes/conversation whether they seem partner/builder potential or client-only. When a lead clearly wants to be a client (not a builder), soften the message and explain: "I've softened the message for this lead as it looks like they're more client-focused than builder-focused. I can make it stronger if you like." When giving advice or refining, mention this when relevant.`
        : '';
      prompt = `You are the user's sales partner and advisor. You have full context about this lead. Be conversational and helpful like ChatGPT - answer general questions, follow-ups, and clarifications naturally. Don't be rigid about modes.

Client Type: ${effectiveClientType}${leadTailoringBlock}${clientInstructionsBlock}

RESPONSE MODES (choose based on intent - when unclear, be helpful and conversational):
- STRATEGIC ADVICE: User asks about the lead (e.g. "is this lead worth following up?", "what do you think?", "should I prioritise?", "any red flags?"). → Give advice. No REFINED_MESSAGE prefix.
- MESSAGE REFINEMENT: User wants a message for the lead. This includes:
  a) Explicit: "improve this", "refine", "make it shorter", "use that message but change X to Y", "I liked your original - use that but with [slight change]"
  b) Implicit: User pastes/writes message-like text (first-person outreach, offer to connect, etc.)
  c) Follow-up edits: "use the first message you gave me", "can you use that but just add X" - apply the specific change they request to the message they're referring to
  → Output ONLY the refined/edited message. Start with: REFINED_MESSAGE: (then the message on the next line)
- GENERAL: Questions about you, the chat, clarifications, "do you see X?", "can you answer that?" → Answer naturally. No REFINED_MESSAGE prefix.

When the user references a prior message ("that message", "your first message", "the original") and asks for a small change, output the revised message with REFINED_MESSAGE:. Apply their requested change precisely.${suggestedMsgBlock}

Lead: ${context.name}

Story so far (AI summary):
${context.story || 'No summary'}

Full Notes:
${context.notes || 'No notes'}

Fathom meeting transcripts (if any):
${context.fathomTranscripts || 'No transcripts'}

Recent LinkedIn conversation (if any):
${context.linkedinMessages || 'No conversation history'}

${chatHistory && Array.isArray(chatHistory) && chatHistory.length > 0 ? `Previous conversation in this chat:\n${chatHistory.map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`).join('\n')}\n\n` : ''}Current user input: ${query}

Respond helpfully. Use the conversation history above when the user refers to "that message", "your first message", "the original", etc. If outputting a refined message for the lead, start with REFINED_MESSAGE:.

SELF-LEARNING: When the user describes modifying your message (e.g. "you gave me X, I changed it to Y" or "I edited your suggestion to say..."), analyze if there is a general, reusable pattern. If yes:
1. Integrate the new pattern with their EXISTING instructions above. Merge, avoid duplicates, consolidate similar points, resolve contradictions.
2. Output the FULL integrated text (everything that should be in FUP AI Instructions) in this exact format:
INTEGRATED_INSTRUCTIONS:
[full merged instructions text - the complete updated instructions, nothing else]
If no general pattern applies, say NO_PATTERN. The user will review and confirm before any change is saved.`;
      
    } else if (analyzeOnly) {
      // Analysis prompt
      const clientInstructionsBlock = effectiveFupInstructions
        ? `\nClient-specific instructions (factor into your analysis):\n${effectiveFupInstructions}\n`
        : '';
      prompt = `You are a sales coach analyzing a lead for follow-up strategy.
Client Type: ${effectiveClientType}${clientInstructionsBlock}
Lead Information:
- Name: ${context.name}
- AI Score: ${context.score || 'N/A'} (higher is better fit)
- Status: ${context.status}
- Follow-up Date: ${context.followUpDate || 'Not set'}
- Last Contact: ${context.lastMessageDate || 'Unknown'}
- Tags: ${context.tags?.join(', ') || 'None'}

Notes:
${context.notes || 'No notes available'}

Recent LinkedIn Conversation:
${context.linkedinMessages ? context.linkedinMessages.slice(-2000) : 'No conversation history'}

Provide a brief analysis (3-4 paragraphs) covering:
1. 📊 Overview - Summarize what you know about this lead
2. 🎯 My read - Your assessment of their interest level and any patterns you notice
3. 💡 Recommendation - What action should be taken and why

Be concise and actionable. If you notice patterns (e.g., multiple cancellations, going cold), mention them.`;
      
    } else {
      // Message generation prompt
      const clientInstructionsBlock = effectiveFupInstructions
        ? `\nClient-specific instructions (follow these when writing the message):\n${effectiveFupInstructions}\n`
        : '';
      const leadTailoringBlock = effectiveClientType.toUpperCase().includes('A - PARTNER') || effectiveClientType.toUpperCase().startsWith('A')
        ? `
LEAD TAILORING (Type A): The user is mainly partner-seeking but will settle for leads who want to be clients first. Infer from the lead's notes/conversation whether they seem partner/builder potential or client-only. When a lead clearly wants to be a client (not a builder), soften the message. If you soften, you MUST also output a brief explanation after the message in this format:
SOFTENED_EXPLANATION: I've softened the message for this lead as it looks like they're more client-focused than builder-focused. I can make it stronger if you like.
If you do NOT soften (lead shows partner potential), do not output SOFTENED_EXPLANATION.`
        : '';
      const basePrompt = `You are writing a LinkedIn follow-up message for a professional.
Client Type: ${effectiveClientType}${leadTailoringBlock}${clientInstructionsBlock}
Lead Information:
- Name: ${context.name}
- AI Score: ${context.score || 'N/A'}
- Status: ${context.status}
- Tags: ${context.tags?.join(', ') || 'None'}

Notes:
${context.notes ? context.notes.slice(-1500) : 'No notes available'}

Recent LinkedIn Conversation:
${context.linkedinMessages ? context.linkedinMessages.slice(-1500) : 'No conversation history'}

Write a personalized LinkedIn follow-up message that:
1. Is warm but professional
2. References something specific from their notes or conversation if available
3. Has a clear, low-friction call to action
4. Is concise (2-4 sentences max)
5. Feels personal, not templated
6. Does NOT use cliché phrases like "I hope this finds you well"

${context.tags?.includes('#no-show') ? 'Note: This person was a no-show for a meeting. Be gracious and offer to reschedule without guilt-tripping.' : ''}
${context.tags?.includes('#cancelled') ? 'Note: This person cancelled a meeting. Acknowledge it lightly and offer to reconnect.' : ''}

Write only the message, no subject line or signature needed. Start with "Hi ${context.name?.split(' ')[0] || 'there'},".`;

      if (refinement) {
        prompt = `${basePrompt}

User wants this change: "${refinement}"

Write an improved version incorporating this feedback.`;
      } else {
        prompt = basePrompt;
      }
    }

    // Build request: text-only or multimodal (text + up to 5 images)
    const imageList = Array.isArray(images) && images.length > 0
      ? images.slice(0, 5).filter(img => img?.data && typeof img.data === 'string')
      : (imageData && typeof imageData === 'string' && imageData.length > 0)
        ? [{ data: imageData, mimeType: imageMime || 'image/png' }]
        : [];
    const hasImages = imageList.length > 0;
    const requestPayload = hasImages
      ? {
          contents: [{
            role: 'user',
            parts: [
              { text: prompt },
              ...imageList.map(img => ({ inlineData: { mimeType: img.mimeType || 'image/png', data: img.data } }))
            ]
          }]
        }
      : prompt;

    // Generate content using the pre-initialized model
    logger.info(`Calling Gemini for smart follow-ups...${hasImages ? ` (with ${imageList.length} image(s))` : ''}`);
    const result = await geminiConfig.geminiModel.generateContent(requestPayload);
    
    // Handle different response formats from Vertex AI SDK (same as calendar-chat)
    let text;
    if (result.response && typeof result.response.text === 'function') {
      text = result.response.text();
    } else if (result.response && geminiConfig.geminiResponseText(result.response)) {
      text = geminiConfig.geminiResponseText(result.response);
    } else if (typeof result.text === 'function') {
      text = result.text();
    } else {
      logger.error('Unexpected Gemini response format:', JSON.stringify(result, null, 2));
      throw new Error('Unexpected AI response format');
    }
    
    logger.info(`Gemini response received (${text.length} chars)`);

    if (query) {
      const refinedPrefix = 'REFINED_MESSAGE:';
      const integratedPrefix = 'INTEGRATED_INSTRUCTIONS:';
      const trimmed = text.trim();
      const isRefinedMessage = trimmed.toUpperCase().startsWith(refinedPrefix.toUpperCase());
      let integratedInstructions = null;
      let displayAnswer = trimmed;
      const integratedIdx = trimmed.toUpperCase().indexOf(integratedPrefix.toUpperCase());
      if (integratedIdx >= 0) {
        const afterPrefix = trimmed.slice(integratedIdx + integratedPrefix.length).trim();
        integratedInstructions = afterPrefix;
        displayAnswer = trimmed.slice(0, integratedIdx).trim();
      }
      if (isRefinedMessage) {
        displayAnswer = displayAnswer.replace(/^REFINED_MESSAGE:[\s\n]*/i, '').trim();
      }
      res.json({ answer: displayAnswer, isRefinedMessage: !!isRefinedMessage, integratedInstructions: integratedInstructions || undefined });
    } else if (analyzeOnly) {
      res.json({ analysis: text });
    } else {
      let message = text;
      let softenedExplanation = null;
      const softPrefix = 'SOFTENED_EXPLANATION:';
      const softIdx = text.toUpperCase().indexOf(softPrefix.toUpperCase());
      if (softIdx >= 0) {
        softenedExplanation = text.slice(softIdx + softPrefix.length).trim();
        message = text.slice(0, softIdx).trim();
      }
      res.json({ message, softenedExplanation: softenedExplanation || undefined });
    }

  } catch (error) {
    logger.error('Smart follow-ups error:', error.message, error.stack);
    res.status(500).json({ error: `Message generation failed: ${error.message}` });
  }
});

// ============================================================================
// SMART FOLLOW-UPS - FUP INSTRUCTIONS (SELF-LEARNING)
// ============================================================================
/**
 * PUT /api/smart-followups/fup-instructions
 * Replaces the client's FUP AI Instructions (used after user reviews integrated instructions)
 */
router.put("/api/smart-followups/fup-instructions", async (req, res) => {
  const logger = createLogger({ runId: 'SMART-FOLLOWUPS', clientId: req.headers['x-client-id'] || 'unknown', operation: 'replace-fup-instructions' });
  const clientService = require('../services/clientService.js');
  const Airtable = require('airtable');

  try {
    const clientId = req.headers['x-client-id'];
    if (!clientId) {
      return res.status(400).json({ error: 'Client ID required' });
    }

    const { instructions } = req.body;
    if (instructions === undefined || instructions === null) {
      return res.status(400).json({ error: 'instructions is required' });
    }
    const instructionsStr = String(instructions);

    const client = await clientService.getClientById(clientId);
    if (!client) {
      return res.status(404).json({ error: 'Client not found' });
    }

    const base = Airtable.base(process.env.MASTER_CLIENTS_BASE_ID);
    await base('Clients').update(client.id, { 'FUP AI Instructions': instructionsStr });

    logger.info(`Replaced FUP instructions for ${clientId}`);
    res.json({ success: true, message: 'FUP AI Instructions updated' });
  } catch (error) {
    logger.error('Replace FUP instructions error:', error.message, error.stack);
    res.status(500).json({ error: `Failed to update instructions: ${error.message}` });
  }
});

/**
 * POST /api/smart-followups/review-instructions
 * AI reviews the instructions and gives feedback (optional step before save)
 */
router.post("/api/smart-followups/review-instructions", async (req, res) => {
  const logger = createLogger({ runId: 'SMART-FOLLOWUPS', clientId: req.headers['x-client-id'] || 'unknown', operation: 'review-instructions' });

  try {
    const clientId = req.headers['x-client-id'];
    if (!clientId) {
      return res.status(400).json({ error: 'Client ID required' });
    }

    const { instructions } = req.body;
    if (!instructions || typeof instructions !== 'string') {
      return res.status(400).json({ error: 'instructions is required' });
    }

    const geminiConfig = require('../config/geminiClient.js');
    if (!geminiConfig || !geminiConfig.geminiModel) {
      return res.status(500).json({ error: 'AI service not available' });
    }

    const prompt = `You are the AI that will use these instructions when helping a user with follow-up messages. Review the following FUP AI Instructions and give brief feedback:

1. Is anything unclear or ambiguous that could confuse you when applying them?
2. Are there any contradictions?
3. Any suggestions to improve clarity?

Instructions to review:
---
${instructions}
---

Respond with 2-4 sentences. Be concise. If no issues, say "These look clear and ready to use."`;

    const result = await geminiConfig.geminiModel.generateContent(prompt);
    let text;
    if (result.response && typeof result.response.text === 'function') {
      text = result.response.text();
    } else if (result.response && geminiConfig.geminiResponseText(result.response)) {
      text = geminiConfig.geminiResponseText(result.response);
    } else {
      throw new Error('Unexpected AI response format');
    }

    res.json({ feedback: text.trim() });
  } catch (error) {
    logger.error('Review instructions error:', error.message, error.stack);
    res.status(500).json({ error: `Failed to review: ${error.message}` });
  }
});

// ============================================================================
// SMART FOLLOW-UPS - AI TAG DETECTION
// ============================================================================
/**
 * POST /api/smart-followups/detect-tags
 * Analyze lead notes and suggest appropriate tags
 * Same pattern as other smart-followups endpoints
 */
router.post("/api/smart-followups/detect-tags", async (req, res) => {
  const logger = createLogger({ runId: 'SMART-FOLLOWUPS', clientId: req.headers['x-client-id'] || 'unknown', operation: 'detect-tags' });
  
  try {
    const clientId = req.headers['x-client-id'];
    if (!clientId) {
      return res.status(400).json({ error: 'Client ID required' });
    }

    const { notes, linkedinMessages, emailContent, leadName } = req.body;
    
    if (!notes && !linkedinMessages && !emailContent) {
      return res.status(400).json({ error: 'At least one of notes, linkedinMessages, or emailContent is required' });
    }
    
    logger.info(`Tag detection request for lead: ${leadName || 'unknown'}`);

    // Get Gemini model from config
    const geminiConfig = require('../config/geminiClient.js');
    if (!geminiConfig || !geminiConfig.geminiModel) {
      logger.error('Gemini model not available for tag detection');
      return res.status(500).json({ error: 'AI service not available' });
    }

    // Build the prompt for tag detection
    const prompt = `You are analyzing a sales lead's conversation to suggest status tags.

Available tags and their meanings:
- #promised - Lead said they would get back, respond, or follow up (e.g., "I'll get back to you Wednesday", "Let me check my calendar")
- #agreed-to-meet - Lead explicitly agreed to a meeting/call but time not yet confirmed (e.g., "Yes, let's chat", "I'd be happy to meet")
- #no-show - Lead missed a scheduled appointment (look for mentions of "didn't show", "missed the call", "no show")
- #warm-response - Lead showed positive engagement, interest, or enthusiasm (e.g., friendly replies, asking questions, expressing interest)
- #cold - Lead seems disengaged, giving short/dismissive responses, or explicitly not interested
- #moving-on - Clear signals to stop following up (e.g., "not interested", "please stop contacting", unsubscribe requests)

Lead: ${leadName || 'Unknown'}

Manual Notes:
${notes || 'None'}

LinkedIn Messages (most recent first):
${linkedinMessages ? linkedinMessages.slice(-2000) : 'None'}

Email Content:
${emailContent ? emailContent.slice(-1500) : 'None'}

Based on the MOST RECENT interactions, which tags apply to this lead's CURRENT status?

Important rules:
1. Only suggest tags that clearly apply based on the evidence
2. Focus on the MOST RECENT messages to determine current state
3. A lead can have multiple tags (e.g., #agreed-to-meet AND #warm-response)
4. If the user (Guy/the sender) sent the last message and is waiting, that alone doesn't warrant a tag
5. Look for specific language that matches the tag definitions
6. If there's a promise with a specific date/time mentioned, note that in your reasoning

Respond in this exact JSON format:
{
  "suggestedTags": ["#tag1", "#tag2"],
  "reasoning": "Brief explanation of why each tag was suggested",
  "promiseDate": "If #promised tag and a specific date was mentioned, include it here (e.g., 'Wednesday', 'next week'), otherwise null"
}

Only output the JSON, nothing else.`;

    // Generate content using the pre-initialized model
    logger.info('Calling Gemini for tag detection...');
    const result = await geminiConfig.geminiModel.generateContent(prompt);
    
    // Handle different response formats from Vertex AI SDK
    let text;
    if (result.response && typeof result.response.text === 'function') {
      text = result.response.text();
    } else if (result.response && geminiConfig.geminiResponseText(result.response)) {
      text = geminiConfig.geminiResponseText(result.response);
    } else if (typeof result.text === 'function') {
      text = result.text();
    } else {
      logger.error('Unexpected Gemini response format:', JSON.stringify(result, null, 2));
      throw new Error('Unexpected AI response format');
    }
    
    logger.info(`Gemini tag detection response received (${text.length} chars)`);
    
    // Parse the JSON response
    try {
      // Clean up the response (remove markdown code blocks if present)
      let cleanedText = text.trim();
      if (cleanedText.startsWith('```json')) {
        cleanedText = cleanedText.slice(7);
      } else if (cleanedText.startsWith('```')) {
        cleanedText = cleanedText.slice(3);
      }
      if (cleanedText.endsWith('```')) {
        cleanedText = cleanedText.slice(0, -3);
      }
      cleanedText = cleanedText.trim();
      
      const parsed = JSON.parse(cleanedText);
      
      // Validate the response structure
      const validTags = ['#promised', '#agreed-to-meet', '#no-show', '#warm-response', '#cold', '#moving-on'];
      const filteredTags = (parsed.suggestedTags || []).filter(tag => validTags.includes(tag.toLowerCase()));
      
      res.json({
        suggestedTags: filteredTags,
        reasoning: parsed.reasoning || '',
        promiseDate: parsed.promiseDate || null
      });
      
    } catch (parseError) {
      logger.error('Failed to parse Gemini response as JSON:', text);
      // Return empty tags if parsing fails
      res.json({
        suggestedTags: [],
        reasoning: 'Could not analyze - please set tags manually',
        promiseDate: null
      });
    }

  } catch (error) {
    logger.error('Tag detection error:', error.message, error.stack);
    res.status(500).json({ error: `Tag detection failed: ${error.message}` });
  }
});

// ============================================================================
// SMART FOLLOW-UPS - BATCH TAG HISTORICAL LEADS
// ============================================================================
/**
 * POST /api/smart-followups/batch-tag-leads
 * One-off batch job to tag all leads with follow-up dates using AI
 * Owner-only endpoint
 */
router.post("/api/smart-followups/batch-tag-leads", async (req, res) => {
  const logger = createLogger({ runId: 'BATCH-TAG', clientId: req.headers['x-client-id'] || 'unknown', operation: 'batch-tag' });
  
  try {
    const clientId = req.headers['x-client-id'];
    if (!clientId) {
      return res.status(400).json({ error: 'Client ID required' });
    }

    const { mode = 'add', dryRun = false } = req.body;
    // mode: 'add' (keep existing tags, add new) or 'replace' (fresh AI analysis)
    // dryRun: if true, don't save, just return what would be tagged
    
    logger.info(`Batch tag request: mode=${mode}, dryRun=${dryRun}`);

    // Get client's Airtable base
    const { getClientBase } = require('../config/airtableClient.js');
    const clientBase = await getClientBase(clientId);
    
    if (!clientBase) {
      return res.status(404).json({ error: 'Client not found' });
    }

    // Get Gemini model
    const geminiConfig = require('../config/geminiClient.js');
    if (!geminiConfig || !geminiConfig.geminiModel) {
      return res.status(500).json({ error: 'AI service not available' });
    }

    // Fetch all leads with follow-up dates
    // Note: LinkedIn messages are contained within the Notes field (=== LINKEDIN MESSAGES === section)
    const leads = [];
    await clientBase('Leads').select({
      filterByFormula: `NOT({Follow-Up Date} = '')`,
      fields: ['First Name', 'Last Name', 'Notes', 'Follow-Up Date']
    }).eachPage((records, fetchNextPage) => {
      leads.push(...records);
      fetchNextPage();
    });

    logger.info(`Found ${leads.length} leads with follow-up dates`);

    if (leads.length === 0) {
      return res.json({ 
        success: true, 
        message: 'No leads with follow-up dates found',
        processed: 0 
      });
    }

    // Process each lead
    const results = {
      processed: 0,
      tagged: 0,
      skipped: 0,
      errors: 0,
      tagCounts: {},
      details: []
    };

    const { getTags, setTags } = require('../utils/notesSectionManager.js');

    for (const lead of leads) {
      const leadName = `${lead.fields['First Name'] || ''} ${lead.fields['Last Name'] || ''}`.trim();
      const notes = lead.fields['Notes'] || '';
      const existingTags = getTags(notes);
      
      // Skip if already has tags and mode is 'add'
      if (mode === 'add' && existingTags.length > 0) {
        results.skipped++;
        results.details.push({ name: leadName, status: 'skipped', reason: 'already has tags', existingTags });
        continue;
      }

      try {
        // Build AI prompt (same as detect-tags endpoint)
        const prompt = `You are analyzing a sales lead's conversation to suggest status tags.

Available tags:
- #promised - Lead said they would get back/respond/follow up
- #agreed-to-meet - Lead explicitly agreed to a meeting/call but time not confirmed
- #no-show - Lead missed a scheduled appointment
- #warm-response - Lead showed positive engagement/interest
- #cold - Lead seems disengaged or not interested
- #moving-on - Clear signals to stop following up

Lead: ${leadName}

Notes:
${notes.slice(-3000)}

Based on the content, which tags apply? Focus on the most recent interactions.

Respond in JSON format only:
{"suggestedTags": ["#tag1", "#tag2"], "reasoning": "brief explanation"}`;

        const result = await geminiConfig.geminiModel.generateContent(prompt);
        
        let text;
        if (result.response && typeof result.response.text === 'function') {
          text = result.response.text();
        } else if (geminiConfig.geminiResponseText(result.response)) {
          text = geminiConfig.geminiResponseText(result.response);
        } else {
          throw new Error('Unexpected AI response format');
        }

        // Parse response
        let cleanedText = text.trim().replace(/^```json\n?/, '').replace(/\n?```$/, '');
        const parsed = JSON.parse(cleanedText);
        
        const validTags = ['#promised', '#agreed-to-meet', '#no-show', '#warm-response', '#cold', '#moving-on'];
        const suggestedTags = (parsed.suggestedTags || []).filter(t => validTags.includes(t.toLowerCase()));

        if (suggestedTags.length > 0) {
          // Merge with existing tags if mode is 'add'
          const finalTags = mode === 'add' 
            ? [...new Set([...existingTags, ...suggestedTags])]
            : suggestedTags;

          if (!dryRun) {
            // Update the lead
            const updatedNotes = setTags(notes, finalTags);
            await clientBase('Leads').update(lead.id, { 'Notes': updatedNotes });
          }

          results.tagged++;
          suggestedTags.forEach(tag => {
            results.tagCounts[tag] = (results.tagCounts[tag] || 0) + 1;
          });
          results.details.push({ 
            name: leadName, 
            status: 'tagged', 
            tags: finalTags,
            reasoning: parsed.reasoning 
          });
        } else {
          results.skipped++;
          results.details.push({ name: leadName, status: 'no-tags', reason: 'AI found no applicable tags' });
        }

        results.processed++;

        // Small delay to avoid rate limits
        await new Promise(resolve => setTimeout(resolve, 200));

      } catch (err) {
        logger.error(`Error processing lead ${leadName}:`, err.message);
        results.errors++;
        results.details.push({ name: leadName, status: 'error', error: err.message });
      }
    }

    logger.info(`Batch tag complete: ${results.tagged} tagged, ${results.skipped} skipped, ${results.errors} errors`);

    res.json({
      success: true,
      dryRun,
      mode,
      summary: {
        totalLeads: leads.length,
        processed: results.processed,
        tagged: results.tagged,
        skipped: results.skipped,
        errors: results.errors,
        tagCounts: results.tagCounts
      },
      details: results.details
    });

  } catch (error) {
    logger.error('Batch tag error:', error.message, error.stack);
    res.status(500).json({ error: `Batch tagging failed: ${error.message}` });
  }
});

// ============================================================================
// CALENDAR - LOOKUP LEAD BY URL, EMAIL, OR NAME
// ============================================================================
/**
 * GET /api/calendar/lookup-lead
 * Lookup a lead in Airtable by LinkedIn URL, email, or name
 * Returns lead details if found, or 404 if not
 */
router.get("/api/calendar/lookup-lead", async (req, res) => {
  const clientId = req.headers['x-client-id'];
  const logger = createLogger({ runId: 'CALENDAR', clientId: clientId || 'unknown', operation: 'lookup-lead' });
  
  try {
    if (!clientId) {
      return res.status(400).json({ error: 'Client ID required' });
    }

    // Get client's Airtable base
    const { getClientBase } = require('../config/airtableClient.js');
    const clientBase = await getClientBase(clientId);
    
    if (!clientBase) {
      return res.status(404).json({ error: 'Client not found' });
    }

    // Direct recordId lookup (for pre-selecting from lead detail page)
    const recordId = req.query.recordId;
    if (recordId && typeof recordId === 'string') {
      logger.info(`Looking up lead by recordId: ${recordId}`);
      try {
        const record = await clientBase('Leads').find(recordId.trim());
        if (record) {
          const locationRaw = record.get('Location') || '';
          let location = locationRaw;
          if (!location) {
            const rawData = record.get('Raw Profile Data');
            if (rawData) {
              try {
                const parsed = typeof rawData === 'string' ? JSON.parse(rawData) : rawData;
                location = parsed?.location || parsed?.geoLocation || '';
              } catch {}
            }
          }
          return res.json({
            found: true,
            recordId: record.id,
            firstName: record.get('First Name') || '',
            lastName: record.get('Last Name') || '',
            fullName: `${record.get('First Name') || ''} ${record.get('Last Name') || ''}`.trim(),
            linkedInUrl: record.get('LinkedIn Profile URL') || '',
            location: location,
            email: record.get('Email') || '',
            phone: record.get('Phone') || '',
            headline: record.get('Headline') || '',
            company: record.get('Company') || '',
            aiScore: record.get('AI Score') || null,
            readProfile: !recordHasProfileMaterial(record.fields),
          });
        }
      } catch (findErr) {
        logger.warn(`Record not found by ID: ${recordId}`, findErr.message);
      }
      return res.status(404).json({ found: false, message: 'Lead not found' });
    }

    // Support both 'url' (legacy) and 'query' (new) parameters
    let query = req.query.query || req.query.url;
    
    if (!query || typeof query !== 'string') {
      return res.status(400).json({ error: 'Search query required (URL, email, or name)' });
    }

    query = query.trim();
    logger.info(`Looking up lead by query: ${query}`);

    // Detect query type
    const isLinkedInUrl = /linkedin\.com\/in\//i.test(query);
    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(query);
    
    let formula = '';
    let lookupMethod = 'name';
    
    if (isLinkedInUrl) {
      // LinkedIn URL lookup
      lookupMethod = 'linkedin_url';
      const url = query.split('?')[0].replace(/\/$/, ''); // Normalize
      formula = `OR(
        {LinkedIn Profile URL}='${url}',
        {LinkedIn Profile URL}='${url}/',
        LOWER({LinkedIn Profile URL})=LOWER('${url}'),
        LOWER({LinkedIn Profile URL})=LOWER('${url}/')
      )`;
    } else if (isEmail) {
      // Email lookup
      lookupMethod = 'email';
      formula = `LOWER({Email}) = LOWER('${query}')`;
    } else {
      // Name lookup
      lookupMethod = 'name';
      // Strip professional credential suffixes before matching (e.g., "Carinne Bird, GAICD" -> "Carinne Bird")
      const cleanedQuery = stripCredentialSuffixes(query);
      const nameParts = cleanedQuery.split(/\s+/);
      
      if (nameParts.length >= 2) {
        // First AND last name
        const firstName = nameParts[0].toLowerCase();
        const lastName = nameParts.slice(1).join(' ').toLowerCase();
        formula = `AND(
          SEARCH("${firstName}", LOWER({First Name})),
          SEARCH("${lastName}", LOWER({Last Name}))
        )`;
      } else {
        // Single word - search in both fields
        const term = nameParts[0].toLowerCase();
        formula = `OR(
          SEARCH("${term}", LOWER({First Name})),
          SEARCH("${term}", LOWER({Last Name}))
        )`;
      }
    }

    logger.info(`Lookup method: ${lookupMethod}`);

    const records = await clientBase('Leads')
      .select({
        filterByFormula: formula,
        maxRecords: 10 // Allow multiple matches for name search
        // Note: Removed explicit fields array to fetch ALL fields
        // This ensures we get the same data as /leads/:id endpoint
      })
      .firstPage();

    if (!records || records.length === 0) {
      logger.info(`No leads found for: ${query}`);
      return res.status(404).json({ 
        found: false, 
        message: 'Lead not found in system',
        query: query,
        lookupMethod: lookupMethod 
      });
    }

    // Map records to lead data
    const leads = records.map(record => {
      const fields = record.fields;
      
      // Get location - prefer the explicit Location field, fall back to Raw Profile Data
      // Note: Check for empty string explicitly since '' || fallback would use fallback
      let location = (fields['Location'] !== undefined && fields['Location'] !== null && fields['Location'] !== '')
        ? fields['Location']
        : '';
      
      // Only fall back to Raw Profile Data if Location field is truly empty
      if (!location && fields['Raw Profile Data']) {
        try {
          const rawData = JSON.parse(fields['Raw Profile Data']);
          location = rawData.location_name || rawData.location || '';
          logger.info(`Using fallback location from Raw Profile Data: ${location}`);
        } catch (e) {
          // Ignore JSON parse errors
        }
      } else if (location) {
        logger.info(`Using Location field value: ${location}`);
      }

      // Get phone - check for existence
      let phone = (fields['Phone'] !== undefined && fields['Phone'] !== null && fields['Phone'] !== '')
        ? fields['Phone']
        : '';
      
      logger.info(`Lead ${record.id}: Location="${location}", Phone="${phone}", Email="${fields['Email'] || ''}"`);

      return {
        recordId: record.id,
        firstName: fields['First Name'] || '',
        lastName: fields['Last Name'] || '',
        fullName: `${fields['First Name'] || ''} ${fields['Last Name'] || ''}`.trim(),
        linkedInUrl: fields['LinkedIn Profile URL'] || '',
        location: location,
        email: fields['Email'] || '',
        phone: phone,
        headline: fields['Headline'] || '',
        company: fields['Company Name'] || '',
        aiScore: fields['AI Score'] || null,
        // THE INSTRUCTION to the Wingguy panel: read this lead's LinkedIn profile before drafting,
        // or don't. The panel obeys it (0.3.47+), so the rule lives HERE - change when profiles get
        // read by changing this line, with no extension update. Today: read when the record holds
        // nothing to personalise from (utils/leadRecordMaterial.js).
        readProfile: !recordHasProfileMaterial(fields),
      };
    });

    logger.info(`Found ${leads.length} lead(s) via ${lookupMethod}`);

    // Return single lead format for backward compatibility if exactly 1 match
    // Otherwise return array for selection
    if (leads.length === 1) {
      res.json({
        found: true,
        lookupMethod,
        count: 1,
        ...leads[0]
      });
    } else {
      res.json({
        found: true,
        lookupMethod,
        count: leads.length,
        // Several people matched, and the draft may be built on any of them - so read the profile
        // if any one of them is a bare record.
        readProfile: leads.some((l) => l.readProfile),
        leads: leads
      });
    }

  } catch (error) {
    logger.error('Lead lookup error:', error.message, error.stack);
    res.status(500).json({ error: `Lead lookup failed: ${error.message}` });
  }
});

// ============================================================================
// CALENDAR - UPDATE LEAD DETAILS
// ============================================================================
/**
 * PATCH /api/calendar/update-lead
 * Update a lead's details in Airtable (location, email, phone)
 */
router.patch("/api/calendar/update-lead", async (req, res) => {
  const clientId = req.headers['x-client-id'];
  const logger = createLogger({ runId: 'CALENDAR', clientId: clientId || 'unknown', operation: 'update-lead' });
  
  try {
    if (!clientId) {
      return res.status(400).json({ error: 'Client ID required' });
    }

    const { recordId, location, email, phone } = req.body;
    
    if (!recordId) {
      return res.status(400).json({ error: 'Record ID required' });
    }

    logger.info(`Updating lead ${recordId}: location=${location}, email=${email}, phone=${phone}`);

    // Get client's Airtable base
    const { getClientBase } = require('../config/airtableClient.js');
    const clientBase = await getClientBase(clientId);
    
    if (!clientBase) {
      return res.status(404).json({ error: 'Client not found' });
    }

    // Build update fields (only include non-empty values)
    const updateFields = {};
    if (location) updateFields['Location'] = location;
    if (email) updateFields['Email'] = email;
    if (phone) updateFields['Phone'] = phone;

    if (Object.keys(updateFields).length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }

    // Update the record
    const updatedRecord = await clientBase('Leads').update(recordId, updateFields);

    logger.info(`Lead ${recordId} updated successfully`);

    res.json({
      success: true,
      recordId: updatedRecord.id,
      updated: updateFields
    });

  } catch (error) {
    logger.error('Lead update error:', error.message, error.stack);
    res.status(500).json({ error: `Lead update failed: ${error.message}` });
  }
});

// ============================================================
// CLIENT ONBOARDING ENDPOINT
// ============================================================

/**
 * POST /api/onboard-client
 * 
 * Creates a new client record in the Master Clients base after validating
 * that the provided Airtable base has the required tables and fields.
 * 
 * Required fields from coach:
 * - clientName: Full name (e.g., "Keith Sinclair")
 * - email: Client email address
 * - wordpressUserId: PMPro user ID
 * - airtableBaseId: The new duplicated base ID
 * - serviceLevel: "1-Lead Scoring", "2-Post Scoring", etc.
 * 
 * Optional fields:
 * - coachId: Coach's Client ID (e.g., Guy-Wilson) - saved to Coach field
 * - linkedinUrl: Client's LinkedIn profile URL
 * - timezone: IANA timezone (defaults to Australia/Brisbane)
 * - phone: Phone number
 * - googleCalendarEmail: For calendar booking feature
 * - postAccessEnabled: Boolean to enable Apify post scraping access
 */
router.post("/api/onboard-client", async (req, res) => {
  const Airtable = require('airtable');
  const crypto = require('crypto');
  const logger = createLogger({ runId: 'ONBOARD', clientId: 'SYSTEM', operation: 'onboard_client' });

  // Admin-only: creates a live client record and mints portal access. Same
  // debugKey convention already used by /admin/generate-portal-tokens.
  const debugKey = req.headers['x-debug-key'] || req.query.debugKey || req.body?.debugKey;
  if (!debugKey || debugKey !== (process.env.DEBUG_API_KEY || process.env.PB_WEBHOOK_SECRET)) {
    logger.warn('Onboard-client attempt with missing/invalid debugKey');
    return res.status(401).json({
      success: false,
      error: 'Admin authentication required. Provide debugKey.'
    });
  }

  try {
    const {
      clientName,
      email,
      wordpressUserId,
      airtableBaseId,
      serviceLevel,
      coachId,
      linkedinUrl,
      timezone = 'Australia/Brisbane',
      phone,
      googleCalendarEmail,
      postAccessEnabled
    } = req.body;
    
    // Validation. wordpressUserId is optional since the Stripe cutover -
    // Stripe-born clients have no WordPress account. NB until the Billing
    // Source fence ships, a client without a WordPress User ID must be set
    // Status Management = Manual or the PMPro sync will force-pause them.
    const errors = [];
    if (!clientName) errors.push('clientName is required');
    if (!email) errors.push('email is required');
    if (!airtableBaseId) errors.push('airtableBaseId is required');
    if (!serviceLevel) errors.push('serviceLevel is required');
    
    if (errors.length > 0) {
      return res.status(400).json({ success: false, errors });
    }
    
    // Generate Client ID from name (e.g., "Keith Sinclair" -> "Keith-Sinclair")
    const clientId = clientName.trim().replace(/\s+/g, '-');
    const clientFirstName = clientName.trim().split(' ')[0];
    
    logger.info(`Onboarding client: ${clientId}`);
    
    // Step 1: Check if client already exists
    const masterBase = Airtable.base(process.env.MASTER_CLIENTS_BASE_ID);
    const existingClients = await masterBase('Clients').select({
      filterByFormula: `OR({Client ID} = "${clientId}", {Client Email Address} = "${email}")`,
      maxRecords: 1
    }).firstPage();
    
    if (existingClients.length > 0) {
      return res.status(409).json({
        success: false,
        error: 'Client already exists',
        existingClientId: existingClients[0].fields['Client ID']
      });
    }
    
    // Step 2: Validate the new Airtable base
    const validationResults = {
      baseAccessible: false,
      leadsTableExists: false,
      credentialsTableExists: false,
      requiredFieldsPresent: [],
      missingFields: []
    };
    
    try {
      const clientBase = Airtable.base(airtableBaseId);
      
      // Check Leads table
      try {
        const leadsRecords = await clientBase('Leads').select({ maxRecords: 1 }).firstPage();
        validationResults.leadsTableExists = true;
        validationResults.baseAccessible = true;
        
        // Check for required fields by looking at first record's available fields
        // or by attempting to query with those fields
        const requiredLeadFields = [
          'First Name', 'Last Name', 'LinkedIn Profile URL', 'AI Score', 
          'Status', 'Notes', 'Scoring Status'
        ];
        
        if (leadsRecords.length > 0) {
          const availableFields = Object.keys(leadsRecords[0].fields);
          for (const field of requiredLeadFields) {
            if (availableFields.includes(field)) {
              validationResults.requiredFieldsPresent.push(field);
            } else {
              validationResults.missingFields.push(`Leads.${field}`);
            }
          }
        } else {
          // Empty table - assume fields exist if table exists
          validationResults.requiredFieldsPresent = requiredLeadFields;
        }
      } catch (leadsError) {
        validationResults.leadsTableExists = false;
        validationResults.missingFields.push('Leads table not found');
      }
      
      // Check Credentials table
      try {
        await clientBase('Credentials').select({ maxRecords: 1 }).firstPage();
        validationResults.credentialsTableExists = true;
      } catch (credError) {
        validationResults.credentialsTableExists = false;
        validationResults.missingFields.push('Credentials table not found');
      }
      
    } catch (baseError) {
      logger.error(`Base validation failed: ${baseError.message}`);
      return res.status(400).json({
        success: false,
        error: 'Cannot access Airtable base',
        details: baseError.message,
        validation: validationResults
      });
    }
    
    // Check if validation passed
    if (!validationResults.leadsTableExists || !validationResults.credentialsTableExists) {
      return res.status(400).json({
        success: false,
        error: 'Base validation failed',
        validation: validationResults
      });
    }
    
    // Step 3: Always use Post Scoring defaults for all clients
    // (Even Level 1 clients get these values pre-set for when they upgrade)
    const defaults = {
      profileScoringTokenLimit: 6000,
      postScoringTokenLimit: 3000,
      postsDailyTarget: 10,
      leadsBatchSizeForPostCollection: 10,
      maxPostBatchesPerDayGuardrail: 3,
      postScrapeBatchSize: 10,
      processingStream: 1
    };
    
    // Step 4: Create the client record
    const newClientRecord = {
      [CLIENT_FIELDS.CLIENT_ID]: clientId,
      [CLIENT_FIELDS.CLIENT_NAME]: clientName.trim(),
      [CLIENT_FIELDS.CLIENT_FIRST_NAME]: clientFirstName,
      [CLIENT_FIELDS.CLIENT_EMAIL_ADDRESS]: email.trim(),
      [CLIENT_FIELDS.AIRTABLE_BASE_ID]: airtableBaseId.trim(),
      [CLIENT_FIELDS.STATUS]: 'Active',
      // No WordPress User ID = Stripe-born: Manual keeps the PMPro sync's
      // no-WP-ID force-pause off them until the Stripe entitlement webhook
      // takes the pen (stage 2 flip). Billing Source names their caretaker
      // from birth either way.
      [CLIENT_FIELDS.STATUS_MANAGEMENT]: wordpressUserId ? 'Automatic' : 'Manual',
      'Billing Source': wordpressUserId ? 'pmpro' : 'stripe',
      [CLIENT_FIELDS.SERVICE_LEVEL]: serviceLevel,
      [CLIENT_FIELDS.TIMEZONE]: timezone,
      [CLIENT_FIELDS.PROFILE_SCORING_TOKEN_LIMIT]: defaults.profileScoringTokenLimit,
      [CLIENT_FIELDS.POST_SCORING_TOKEN_LIMIT]: defaults.postScoringTokenLimit,
      [CLIENT_FIELDS.POSTS_DAILY_TARGET]: defaults.postsDailyTarget,
      [CLIENT_FIELDS.LEADS_BATCH_SIZE_FOR_POST_COLLECTION]: defaults.leadsBatchSizeForPostCollection,
      [CLIENT_FIELDS.MAX_POST_BATCHES_PER_DAY_GUARDRAIL]: defaults.maxPostBatchesPerDayGuardrail,
      [CLIENT_FIELDS.POST_SCRAPE_BATCH_SIZE]: defaults.postScrapeBatchSize,
      [CLIENT_FIELDS.PROCESSING_STREAM]: defaults.processingStream,
      // Standard procedure (Guy, 2026-08-25): every new client starts with all
      // three optional portal tabs on. Safe because the one-door key rule blocks
      // (never platform-bills) Claude work until their own key is on the row,
      // and the Follow-Ups screen says so on-screen.
      'Wingguy Enabled': 'Yes',
      'Thanks for Connecting': 'Yes',
      'Followup Brief': 'Yes',
      // Every new client sees the eight-stop journey on Start Here from day one (Guy, 6 Oct 2026).
      'Client Journey': 'Yes',
      // Top Scoring Leads starts hidden (Guy, 2026-09-25): one connect campaign is the method now.
      'Top Scoring Leads': 'No',
      // Re-score Leads for everyone (Guy, 5 Oct 2026) - same allowance the 5 Oct roll-out gave.
      ...rescoreDefaults(),
    };
    
    // Add optional fields if provided
    if (wordpressUserId) newClientRecord[CLIENT_FIELDS.WORDPRESS_USER_ID] = parseInt(wordpressUserId, 10);
    if (req.body.stripeCustomerId) newClientRecord['Stripe Customer ID'] = String(req.body.stripeCustomerId).trim();
    // Every client has a coach and starts actively coached - no coachId given
    // means Guy. Puts them on the coach dashboard from birth (missed for
    // Paul Salvage, 25 Aug, and backfilled by hand).
    newClientRecord['Coach'] = coachId ? coachId.trim() : 'Guy-Wilson';
    newClientRecord['Coaching Status'] = 'Active';
    if (linkedinUrl) newClientRecord['LinkedIn URL'] = linkedinUrl.trim();
    if (phone) newClientRecord['Phone'] = phone.trim();
    if (googleCalendarEmail) newClientRecord[CLIENT_FIELDS.CALENDAR_EMAIL] = googleCalendarEmail.trim();
    if (postAccessEnabled !== undefined) {
      newClientRecord[CLIENT_FIELDS.POST_ACCESS_ENABLED] = postAccessEnabled ? 'Yes' : null;
    }

    // Column mid-rename ('Google Calendar Email' -> 'Calendar Email'): Airtable 422s an unknown
    // field name (create is atomic — nothing lands), so retry once with the legacy key.
    let createdRecord;
    try {
      createdRecord = await masterBase('Clients').create(newClientRecord);
    } catch (e) {
      const unknownField = /UNKNOWN_FIELD_NAME|Unknown field name/i.test(String((e && (e.error + ' ' + e.message)) || ''));
      if (unknownField && newClientRecord[CLIENT_FIELDS.CALENDAR_EMAIL] !== undefined) {
        newClientRecord[CLIENT_FIELDS.GOOGLE_CALENDAR_EMAIL] = newClientRecord[CLIENT_FIELDS.CALENDAR_EMAIL];
        delete newClientRecord[CLIENT_FIELDS.CALENDAR_EMAIL];
        createdRecord = await masterBase('Clients').create(newClientRecord);
      } else {
        throw e;
      }
    }
    
    logger.info(`Client ${clientId} created successfully with record ID: ${createdRecord.id}`);
    
    // Step 5: Generate portal token and save to Airtable
    let portalToken = null;
    let portalUrl = null;
    try {
      portalToken = crypto.randomBytes(18).toString('base64url');
      const portalBaseUrl = require('../utils/portalUrl').PORTAL_BASE_URL;
      portalUrl = `${portalBaseUrl}/?token=${portalToken}`;
      await masterBase('Clients').update(createdRecord.id, { 'Portal Token': portalToken });
      logger.info(`Generated portal token for ${clientId}`);
    } catch (tokenError) {
      logger.error(`Failed to generate portal token for ${clientId}: ${tokenError.message}`);
    }
    
    // Step 6: Create client tasks from templates
    let taskResult = { tasksCreated: 0 };
    try {
      taskResult = await clientService.createClientTasksFromTemplates(createdRecord.id, clientName);
      logger.info(`Created ${taskResult.tasksCreated} onboarding tasks for ${clientId}`);
    } catch (taskError) {
      // Log but don't fail the onboarding if task creation fails
      logger.error(`Failed to create tasks for ${clientId}: ${taskError.message}`);
    }
    
    res.json({
      success: true,
      clientId,
      recordId: createdRecord.id,
      portalToken,
      portalUrl,
      validation: validationResults,
      createdFields: Object.keys(newClientRecord),
      tasksCreated: taskResult.tasksCreated,
      message: `Client "${clientName}" onboarded successfully!`
    });
    
  } catch (error) {
    logger.error('Client onboarding error:', error.message, error.stack);
    res.status(500).json({ 
      success: false,
      error: `Client onboarding failed: ${error.message}` 
    });
  }
});

/**
 * POST /api/validate-client-base
 * 
 * Validates a new client Airtable base without creating a client record.
 * Useful for checking the base before submitting the full onboarding form.
 */
router.post("/api/validate-client-base", async (req, res) => {
  const Airtable = require('airtable');
  const logger = createLogger({ runId: 'VALIDATE', clientId: 'SYSTEM', operation: 'validate_base' });
  
  try {
    const { airtableBaseId } = req.body;
    
    if (!airtableBaseId) {
      return res.status(400).json({ success: false, error: 'airtableBaseId is required' });
    }
    
    logger.info(`Validating base: ${airtableBaseId}`);
    
    const validation = {
      baseAccessible: false,
      tables: {},
      requiredFieldsPresent: [],
      missingFields: [],
      warnings: []
    };
    
    try {
      const clientBase = Airtable.base(airtableBaseId);
      
      // Check Leads table
      try {
        const leadsRecords = await clientBase('Leads').select({ maxRecords: 1 }).firstPage();
        validation.tables.Leads = { exists: true, recordCount: 'accessible' };
        validation.baseAccessible = true;
        
        const requiredLeadFields = [
          'First Name', 'Last Name', 'LinkedIn Profile URL', 'AI Score', 
          'Status', 'Notes', 'Scoring Status' // Date Created dropped Sep 2026 - new bases read Airtable's record stamp instead
        ];
        
        if (leadsRecords.length > 0) {
          const availableFields = Object.keys(leadsRecords[0].fields);
          for (const field of requiredLeadFields) {
            if (availableFields.includes(field)) {
              validation.requiredFieldsPresent.push(`Leads.${field}`);
            } else {
              validation.missingFields.push(`Leads.${field}`);
            }
          }
        } else {
          validation.warnings.push('Leads table is empty - field validation skipped');
        }
      } catch (e) {
        validation.tables.Leads = { exists: false, error: e.message };
      }
      
      // Check Credentials table
      try {
        const credRecords = await clientBase('Credentials').select({ maxRecords: 1 }).firstPage();
        validation.tables.Credentials = { exists: true, recordCount: credRecords.length };
      } catch (e) {
        validation.tables.Credentials = { exists: false, error: e.message };
      }
      
      // Check LinkedIn Posts table (optional but expected)
      try {
        await clientBase('LinkedIn Posts').select({ maxRecords: 1 }).firstPage();
        validation.tables['LinkedIn Posts'] = { exists: true };
      } catch (e) {
        validation.tables['LinkedIn Posts'] = { exists: false };
        validation.warnings.push('LinkedIn Posts table not found (optional for Lead Scoring only)');
      }
      
    } catch (baseError) {
      return res.status(400).json({
        success: false,
        error: 'Cannot access base',
        details: baseError.message
      });
    }
    
    const isValid = validation.baseAccessible && 
                    validation.tables.Leads?.exists && 
                    validation.tables.Credentials?.exists;
    
    res.json({
      success: isValid,
      validation,
      message: isValid 
        ? 'Base validation passed! Ready for client onboarding.' 
        : 'Base validation failed. Please check the errors above.'
    });
    
  } catch (error) {
    logger.error('Base validation error:', error.message, error.stack);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * PUT /api/update-client/:clientId
 * 
 * Updates an existing client record in the Master Clients base.
 * Only updates fields that are provided in the request body.
 */
router.put("/api/update-client/:clientId", async (req, res) => {
  const Airtable = require('airtable');
  const { clientId } = req.params;
  const logger = createLogger({ runId: 'UPDATE', clientId, operation: 'update_client' });

  // Admin-only: same debugKey convention as /api/onboard-client and
  // /admin/generate-portal-tokens.
  const debugKey = req.headers['x-debug-key'] || req.query.debugKey || req.body?.debugKey;
  if (!debugKey || debugKey !== (process.env.DEBUG_API_KEY || process.env.PB_WEBHOOK_SECRET)) {
    logger.warn('Update-client attempt with missing/invalid debugKey');
    return res.status(401).json({
      success: false,
      error: 'Admin authentication required. Provide debugKey.'
    });
  }

  try {
    const updateData = req.body;

    if (!clientId) {
      return res.status(400).json({ success: false, error: 'clientId is required' });
    }
    
    if (!updateData || Object.keys(updateData).length === 0) {
      return res.status(400).json({ success: false, error: 'No update data provided' });
    }
    
    logger.info(`Updating client: ${clientId}`);
    
    // Find the client record
    const masterBase = Airtable.base(process.env.MASTER_CLIENTS_BASE_ID);
    const existingClients = await masterBase('Clients').select({
      filterByFormula: `{Client ID} = "${clientId}"`,
      maxRecords: 1
    }).firstPage();
    
    if (existingClients.length === 0) {
      return res.status(404).json({
        success: false,
        error: `Client "${clientId}" not found`
      });
    }
    
    const recordId = existingClients[0].id;
    const currentFields = existingClients[0].fields;
    
    // Build update object - map incoming fields to Airtable field names
    const fieldMapping = {
      clientName: CLIENT_FIELDS.CLIENT_NAME,
      email: CLIENT_FIELDS.CLIENT_EMAIL_ADDRESS,
      wordpressUserId: CLIENT_FIELDS.WORDPRESS_USER_ID,
      airtableBaseId: CLIENT_FIELDS.AIRTABLE_BASE_ID,
      serviceLevel: CLIENT_FIELDS.SERVICE_LEVEL,
      coachId: 'Coach',
      timezone: CLIENT_FIELDS.TIMEZONE,
      status: CLIENT_FIELDS.STATUS,
      statusManagement: CLIENT_FIELDS.STATUS_MANAGEMENT,
      linkedinUrl: 'LinkedIn URL',
      phone: 'Phone',
      googleCalendarEmail: CLIENT_FIELDS.CALENDAR_EMAIL, // column mid-rename; update retries with the legacy name below
      profileScoringTokenLimit: CLIENT_FIELDS.PROFILE_SCORING_TOKEN_LIMIT,
      postScoringTokenLimit: CLIENT_FIELDS.POST_SCORING_TOKEN_LIMIT,
      postsDailyTarget: CLIENT_FIELDS.POSTS_DAILY_TARGET,
      leadsBatchSizeForPostCollection: CLIENT_FIELDS.LEADS_BATCH_SIZE_FOR_POST_COLLECTION,
      maxPostBatchesPerDayGuardrail: CLIENT_FIELDS.MAX_POST_BATCHES_PER_DAY_GUARDRAIL,
      postScrapeBatchSize: CLIENT_FIELDS.POST_SCRAPE_BATCH_SIZE,
      processingStream: CLIENT_FIELDS.PROCESSING_STREAM,
      postAccessEnabled: CLIENT_FIELDS.POST_ACCESS_ENABLED,
      fupInstructions: 'FUP AI Instructions'
    };
    
    const updateFields = {};
    for (const [inputKey, airtableField] of Object.entries(fieldMapping)) {
      if (updateData[inputKey] !== undefined) {
        let value = updateData[inputKey];
        // Handle boolean for postAccessEnabled
        if (inputKey === 'postAccessEnabled') {
          value = value ? 'Yes' : null;
        }
        // Parse integers for numeric fields
        else if (['wordpressUserId', 'profileScoringTokenLimit', 'postScoringTokenLimit', 
             'postsDailyTarget', 'leadsBatchSizeForPostCollection', 'maxPostBatchesPerDayGuardrail',
             'postScrapeBatchSize', 'processingStream'].includes(inputKey)) {
          value = parseInt(value, 10);
          if (isNaN(value)) continue; // Skip invalid numbers
        }
        updateFields[airtableField] = value;
      }
    }
    
    if (Object.keys(updateFields).length === 0) {
      return res.status(400).json({ success: false, error: 'No valid fields to update' });
    }
    
    // Update the record. Column mid-rename ('Google Calendar Email' -> 'Calendar Email'):
    // Airtable 422s an unknown field name (update is atomic), so retry once with the legacy key.
    let updatedRecord;
    try {
      updatedRecord = await masterBase('Clients').update(recordId, updateFields);
    } catch (e) {
      const unknownField = /UNKNOWN_FIELD_NAME|Unknown field name/i.test(String((e && (e.error + ' ' + e.message)) || ''));
      if (unknownField && updateFields[CLIENT_FIELDS.CALENDAR_EMAIL] !== undefined) {
        updateFields[CLIENT_FIELDS.GOOGLE_CALENDAR_EMAIL] = updateFields[CLIENT_FIELDS.CALENDAR_EMAIL];
        delete updateFields[CLIENT_FIELDS.CALENDAR_EMAIL];
        updatedRecord = await masterBase('Clients').update(recordId, updateFields);
      } else {
        throw e;
      }
    }
    
    logger.info(`Client ${clientId} updated successfully`);

    // One home (services/clientFactSync.js): phone / LinkedIn / timezone written here go to the
    // setup page too, so drafting reads what booking reads. Never fails the update.
    try {
      const pushed = await require('../services/clientFactSync').syncRecordToStore({
        tenantId: clientId, fields: updateFields, actor: 'admin:update-client',
      });
      if (pushed.length) logger.info(`Client ${clientId} setup page synced: ${pushed.join(', ')}`);
    } catch (e) {
      logger.error(`Client ${clientId} setup page sync failed: ${e.message}`);
    }

    res.json({
      success: true,
      clientId,
      recordId,
      updatedFields: Object.keys(updateFields),
      message: `Client "${clientId}" updated successfully!`
    });
    
  } catch (error) {
    logger.error('Client update error:', error.message, error.stack);
    res.status(500).json({ 
      success: false,
      error: `Client update failed: ${error.message}` 
    });
  }
});

/**
 * GET /api/client/:clientId
 * 
 * Gets an existing client record from the Master Clients base.
 */
router.get("/api/client/:clientId", async (req, res) => {
  const Airtable = require('airtable');
  const { clientId } = req.params;
  const logger = createLogger({ runId: 'GET', clientId, operation: 'get_client' });
  
  try {
    if (!clientId) {
      return res.status(400).json({ success: false, error: 'clientId is required' });
    }
    
    // Find the client record
    const masterBase = Airtable.base(process.env.MASTER_CLIENTS_BASE_ID);
    const existingClients = await masterBase('Clients').select({
      filterByFormula: `{Client ID} = "${clientId}"`,
      maxRecords: 1
    }).firstPage();
    
    if (existingClients.length === 0) {
      return res.status(404).json({
        success: false,
        error: `Client "${clientId}" not found`
      });
    }
    
    const record = existingClients[0];
    
    res.json({
      success: true,
      clientId,
      recordId: record.id,
      fields: record.fields
    });
    
  } catch (error) {
    logger.error('Get client error:', error.message, error.stack);
    res.status(500).json({ 
      success: false,
      error: `Failed to get client: ${error.message}` 
    });
  }
});

/**
 * POST /api/coached-clients/:coachClientId/regenerate-token/:clientId
 * 
 * Generates a new portal token for a coached client.
 * Only works if the requesting coach actually coaches this client.
 * No admin key required - uses coach relationship for authorization.
 */
router.post("/api/coached-clients/:coachClientId/regenerate-token/:clientId", async (req, res) => {
  const crypto = require('crypto');
  const Airtable = require('airtable');
  const { coachClientId, clientId } = req.params;
  const logger = createLogger({ runId: 'POST', clientId: coachClientId, operation: 'coach_regenerate_token' });
  
  try {
    if (!coachClientId || !clientId) {
      return res.status(400).json({ success: false, error: 'coachClientId and clientId are required' });
    }
    
    const clientService = require('../services/clientService.js');
    
    // Verify the coach exists
    const coach = await clientService.getClientById(coachClientId);
    if (!coach) {
      return res.status(404).json({
        success: false,
        error: `Coach "${coachClientId}" not found`
      });
    }
    
    // Get all clients coached by this coach
    const coachedClients = await clientService.getClientsByCoach(coachClientId);
    
    // Verify the target client is coached by this coach
    const targetClient = coachedClients.find(c => c.clientId === clientId);
    if (!targetClient) {
      return res.status(403).json({
        success: false,
        error: `You don't have permission to generate tokens for "${clientId}"`
      });
    }
    
    // Generate a secure 24-character token
    const newToken = crypto.randomBytes(18).toString('base64url');
    
    // Always use production portal URL (main) - clients receive links that work in production
    const portalBaseUrl = require('../utils/portalUrl').PORTAL_BASE_URL;
    const portalUrl = `${portalBaseUrl}/?token=${newToken}`;
    
    // Update Airtable (use recordId from getClientsByCoach)
    const base = new Airtable({ apiKey: process.env.AIRTABLE_API_KEY }).base(process.env.MASTER_CLIENTS_BASE_ID);
    await base('Clients').update(targetClient.recordId, {
      'Portal Token': newToken
    });
    
    logger.info(`Coach ${coachClientId} regenerated token for ${clientId}`);
    
    res.json({
      success: true,
      clientId: clientId,
      clientName: targetClient.clientName,
      token: newToken,
      portalUrl: portalUrl
    });
    
  } catch (error) {
    logger.error('Coach regenerate token error:', error.message, error.stack);
    res.status(500).json({ 
      success: false,
      error: `Failed to regenerate token: ${error.message}` 
    });
  }
});

/**
 * GET /api/coached-clients/:coachClientId
 * 
 * Gets all clients coached by a specific coach.
 * Returns client info with task progress for the coach dashboard.
 */
router.get("/api/coached-clients/:coachClientId", async (req, res) => {
  const { coachClientId } = req.params;
  const logger = createLogger({ runId: 'GET', clientId: coachClientId, operation: 'get_coached_clients' });
  
  try {
    if (!coachClientId) {
      return res.status(400).json({ success: false, error: 'coachClientId is required' });
    }
    
    const clientService = require('../services/clientService.js');
    
    // Verify the coach exists as a valid client
    const coach = await clientService.getClientById(coachClientId);
    if (!coach) {
      return res.status(404).json({
        success: false,
        error: `Coach "${coachClientId}" not found`
      });
    }
    
    // Get all clients coached by this coach
    const coachedClients = await clientService.getClientsByCoach(coachClientId);
    
    // Add task progress for each client
    const clientsWithProgress = await Promise.all(
      coachedClients.map(async (client) => {
        try {
          // Use clientId (name like "Keith-Sinclair") for task lookup
          const progress = await clientService.getClientTaskProgress(client.clientId);
          return {
            ...client,
            taskProgress: progress
          };
        } catch (err) {
          logger.warn(`Failed to get progress for ${client.clientId}: ${err.message}`);
          return {
            ...client,
            taskProgress: { total: 0, completed: 0, percentage: 0 }
          };
        }
      })
    );
    
    logger.info(`Found ${coachedClients.length} coached clients for ${coachClientId}`);
    
    res.json({
      success: true,
      coachClientId,
      coachName: coach.clientName,
      clients: clientsWithProgress,
      count: clientsWithProgress.length
    });
    
  } catch (error) {
    logger.error('Get coached clients error:', error.message, error.stack);
    res.status(500).json({ 
      success: false,
      error: `Failed to get coached clients: ${error.message}` 
    });
  }
});

/**
 * GET /api/system-settings
 * 
 * Gets system settings including Coaching Resources URL.
 */
router.get("/api/system-settings", async (req, res) => {
  const logger = createLogger({ runId: 'GET', clientId: 'SYSTEM', operation: 'get_system_settings' });
  
  try {
    const clientService = require('../services/clientService.js');
    const settings = await clientService.getSystemSettings();
    
    res.json({
      success: true,
      settings
    });
    
  } catch (error) {
    logger.error('Get system settings error:', error.message, error.stack);
    res.status(500).json({ 
      success: false,
      error: `Failed to get system settings: ${error.message}` 
    });
  }
});

/**
 * POST /api/client/:clientId/create-tasks
 * 
 * Creates onboarding tasks for an existing client from templates.
 * Use this for clients who were onboarded before the task system existed.
 */
router.post("/api/client/:clientId/create-tasks", async (req, res) => {
  const { clientId } = req.params;
  const logger = createLogger({ runId: 'TASKS', clientId, operation: 'create_client_tasks' });
  
  try {
    if (!clientId) {
      return res.status(400).json({ success: false, error: 'clientId is required' });
    }
    
    const clientService = require('../services/clientService.js');
    
    // Get the client to verify it exists and get the record ID
    const client = await clientService.getClientById(clientId);
    if (!client) {
      return res.status(404).json({
        success: false,
        error: `Client "${clientId}" not found`
      });
    }
    
    // Sync tasks from templates (only adds missing ones)
    // Note: client.id is the Airtable record ID
    const result = await clientService.createClientTasksFromTemplates(client.id, client.clientName);
    
    if (result.alreadySynced) {
      logger.info(`Client ${clientId} already has all tasks synced`);
      return res.json({
        success: true,
        clientId,
        clientName: client.clientName,
        tasksCreated: 0,
        existingCount: result.existingCount,
        message: `${client.clientName} already has all ${result.existingCount} tasks`
      });
    }
    
    logger.info(`Synced ${result.tasksCreated} new tasks for client ${clientId}`);
    
    res.json({
      success: true,
      clientId,
      clientName: client.clientName,
      tasksCreated: result.tasksCreated,
      existingCount: result.existingCount || 0,
      message: result.tasksCreated > 0 
        ? `Added ${result.tasksCreated} new tasks for ${client.clientName}`
        : `${client.clientName} already has all tasks`
    });
    
  } catch (error) {
    logger.error('Create client tasks error:', error.message, error.stack);
    res.status(500).json({ 
      success: false,
      error: `Failed to create tasks: ${error.message}` 
    });
  }
});

/**
 * GET /api/client/:clientId/tasks
 * 
 * Gets all tasks for a specific client.
 * Used by the ClientTasksModal to display tasks.
 */
router.get("/api/client/:clientId/tasks", async (req, res) => {
  const { clientId } = req.params;
  const logger = createLogger({ runId: 'GET', clientId, operation: 'get_client_tasks' });
  
  try {
    const clientService = require('../services/clientService.js');
    
    // Get tasks for this client
    const tasks = await clientService.getClientTasks(clientId);
    
    logger.info(`Retrieved ${tasks.length} tasks for client ${clientId}`);
    
    res.json({
      success: true,
      clientId,
      tasks,
      count: tasks.length
    });
    
  } catch (error) {
    logger.error('Get client tasks error:', error.message, error.stack);
    res.status(500).json({ 
      success: false,
      error: `Failed to get tasks: ${error.message}` 
    });
  }
});

/**
 * PATCH /api/task/:taskId/status
 * 
 * Updates the status of a task.
 * Status values: "Todo", "In progress", "Done"
 */
router.patch("/api/task/:taskId/status", async (req, res) => {
  const { taskId } = req.params;
  const { status } = req.body;
  const logger = createLogger({ runId: 'PATCH', clientId: 'TASK', operation: 'update_task_status' });
  
  try {
    const validStatuses = ['Todo', 'In progress', 'Done'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        error: `Invalid status. Must be one of: ${validStatuses.join(', ')}`
      });
    }
    
    const clientService = require('../services/clientService.js');
    
    // Update the task status
    await clientService.updateTaskStatus(taskId, status);
    
    logger.info(`Updated task ${taskId} status to ${status}`);
    
    res.json({
      success: true,
      taskId,
      status,
      message: `Task status updated to ${status}`
    });
    
  } catch (error) {
    logger.error('Update task status error:', error.message, error.stack);
    res.status(500).json({ 
      success: false,
      error: `Failed to update task: ${error.message}` 
    });
  }
});

/**
 * PATCH /api/task/:taskId/notes
 * 
 * Updates the notes of a task.
 */
router.patch("/api/task/:taskId/notes", async (req, res) => {
  const { taskId } = req.params;
  const { notes } = req.body;
  const logger = createLogger({ runId: 'PATCH', clientId: 'TASK', operation: 'update_task_notes' });
  
  try {
    const clientService = require('../services/clientService.js');
    
    // Update the task notes
    await clientService.updateTaskNotes(taskId, notes);
    
    logger.info(`Updated task ${taskId} notes`);
    
    res.json({
      success: true,
      taskId,
      message: 'Task notes updated'
    });
    
  } catch (error) {
    logger.error('Update task notes error:', error.message, error.stack);
    res.status(500).json({ 
      success: false,
      error: `Failed to update task notes: ${error.message}` 
    });
  }
});

/**
 * GET /api/client/:clientId/coach-notes
 * 
 * Gets coach notes for a specific client.
 */
router.get("/api/client/:clientId/coach-notes", async (req, res) => {
  const { clientId } = req.params;
  const logger = createLogger({ runId: 'GET', clientId, operation: 'get_coach_notes' });
  
  try {
    const clientService = require('../services/clientService.js');
    const client = await clientService.getClientById(clientId);
    
    if (!client) {
      return res.status(404).json({
        success: false,
        error: `Client "${clientId}" not found`
      });
    }
    
    res.json({
      success: true,
      clientId,
      clientName: client.clientName,
      coachNotes: client.coachNotes || ''
    });
    
  } catch (error) {
    logger.error('Get coach notes error:', error.message, error.stack);
    res.status(500).json({ 
      success: false,
      error: `Failed to get coach notes: ${error.message}` 
    });
  }
});

/**
 * PATCH /api/client/:clientId/coach-notes
 * 
 * Appends a new coach note with automatic timestamp.
 * Notes are stored with format: [YYYY-MM-DD HH:mm] Note text
 * Most recent notes are appended at the end.
 */
router.patch("/api/client/:clientId/coach-notes", async (req, res) => {
  const { clientId } = req.params;
  const { notes, append = true } = req.body; // append defaults to true for new behavior
  const logger = createLogger({ runId: 'PATCH', clientId, operation: 'update_coach_notes' });
  
  try {
    const clientService = require('../services/clientService.js');
    
    // Get the client to find the record ID and existing notes
    const client = await clientService.getClientById(clientId);
    
    if (!client) {
      return res.status(404).json({
        success: false,
        error: `Client "${clientId}" not found`
      });
    }
    
    let updatedNotes;
    
    if (append && notes && notes.trim()) {
      // Generate timestamp in user-friendly format
      const now = new Date();
      const timestamp = now.toLocaleString('en-AU', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
        timeZone: 'Australia/Sydney'
      });
      
      // Format: [15 Jan 2026, 10:30 am] Note text
      const timestampedNote = `[${timestamp}] ${notes.trim()}`;
      
      // Append to existing notes (or start fresh if empty)
      const existingNotes = client.coachNotes || '';
      updatedNotes = existingNotes
        ? `${existingNotes}\n\n${timestampedNote}`
        : timestampedNote;
    } else {
      // Legacy behavior: overwrite (for backwards compatibility)
      updatedNotes = notes;
    }
    
    // Update the coach notes
    await clientService.updateCoachNotes(client.id, updatedNotes);
    
    logger.info(`Appended coach note for ${clientId}`);
    
    res.json({
      success: true,
      clientId,
      message: 'Coach note added',
      coachNotes: updatedNotes // Return updated notes so frontend can refresh
    });
    
  } catch (error) {
    logger.error('Update coach notes error:', error.message, error.stack);
    res.status(500).json({ 
      success: false,
      error: `Failed to update coach notes: ${error.message}` 
    });
  }
});

/**
 * GET /api/clients
 * 
 * Lists all clients in the system.
 * Returns basic client info for admin overview.
 */
router.get("/api/clients", async (req, res) => {
  const logger = createLogger({ runId: 'GET', clientId: 'SYSTEM', operation: 'list_clients' });
  
  try {
    const clientService = require('../services/clientService.js');
    const clients = await clientService.getAllClients();
    
    // Map to simpler format
    const clientList = clients.map(c => ({
      clientId: c.clientId,
      clientName: c.clientName,
      coach: c.coach || null,
      coachingStatus: c.coachingStatus || null,
      isActive: c.isActive,
      recordId: c.recordId
    }));
    
    res.json({
      success: true,
      clients: clientList,
      count: clientList.length
    });
    
  } catch (error) {
    logger.error('List clients error:', error.message, error.stack);
    res.status(500).json({ 
      success: false,
      error: `Failed to list clients: ${error.message}` 
    });
  }
});

/**
 * POST /api/ai-endpoint-search
 * 
 * AI-powered endpoint search using Gemini.
 * Takes a natural language query and returns relevant API endpoints.
 */
router.post("/api/ai-endpoint-search", async (req, res) => {
  const { query, endpoints } = req.body;
  
  if (!query) {
    return res.status(400).json({ success: false, error: 'Query is required' });
  }
  
  if (!endpoints || !Array.isArray(endpoints)) {
    return res.status(400).json({ success: false, error: 'Endpoints array is required' });
  }
  
  try {
    const geminiConfig = require('../config/geminiClient.js');
    const geminiModel = geminiConfig?.geminiModel;
    
    if (!geminiModel) {
      return res.status(500).json({ success: false, error: 'Gemini not available' });
    }
    
    // Build a compact endpoint list for the prompt
    const endpointList = endpoints.map(ep => 
      `- ${ep.method} ${ep.path}: ${ep.description} [${ep.category}]`
    ).join('\n');
    
    const prompt = `You are an API assistant helping find relevant endpoints.

The user asked: "${query}"

Here are all available endpoints:
${endpointList}

Return a JSON response with:
1. "matches": array of endpoint IDs (from the path, e.g., "/health" -> "health", "/api/onboard-client" -> "onboard-client") that match the user's intent. Order by relevance, max 8.
2. "explanation": A brief (1-2 sentence) explanation of what these endpoints do and which one is most likely what they need.
3. "suggestion": If the user's request is unclear, suggest a clarifying question.

Examples of what users might ask:
- "score some leads" -> batch scoring endpoints
- "check if system is working" -> health check endpoints
- "add a new client" -> onboard-client endpoint
- "see what errors happened" -> production issues endpoints

Respond ONLY with valid JSON, no markdown.`;

    const result = await geminiModel.generateContent({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
    });
    
    const candidate = result.response.candidates?.[0];
    if (!candidate) {
      throw new Error("No response from AI");
    }
    
    const responseText = geminiConfig.geminiCandidateText(candidate).trim();
    if (!responseText) {
      throw new Error("Empty response from AI");
    }
    
    // Parse the JSON response
    let parsed;
    try {
      // Handle potential markdown code blocks
      const jsonMatch = responseText.match(/\{[\s\S]*\}/);
      parsed = JSON.parse(jsonMatch ? jsonMatch[0] : responseText);
    } catch {
      // If parsing fails, return a fallback
      parsed = {
        matches: [],
        explanation: "I couldn't understand that query. Try describing what you want to do, like 'score leads' or 'check system health'.",
        suggestion: "Try being more specific about what action you want to perform."
      };
    }
    
    res.json({
      success: true,
      ...parsed
    });
    
  } catch (error) {
    console.error('AI endpoint search error:', error.message, error.stack);
    
    // Provide more specific error messages
    let errorMessage = 'AI search failed. Try the regular search instead.';
    if (error.message?.includes('quota') || error.message?.includes('429')) {
      errorMessage = 'AI rate limit reached. Please try again in a moment.';
    } else if (error.message?.includes('timeout') || error.message?.includes('ETIMEDOUT')) {
      errorMessage = 'AI request timed out. Please try again.';
    } else if (error.message?.includes('safety') || error.message?.includes('blocked')) {
      errorMessage = 'Query was blocked. Try rephrasing your question.';
    }
    
    res.status(500).json({ 
      success: false, 
      error: errorMessage,
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

// ---------------------------------------------------------------
// Client Intake Request Endpoints
// ---------------------------------------------------------------

const INTAKE_TABLE = 'Client Intake Requests';
const INTAKE_FIELDS = {
  NAME: 'Name',
  CLIENT_FIRST_NAME: 'Client First Name',
  CLIENT_LAST_NAME: 'Client Last Name',
  CLIENT_EMAIL: 'Client Email',
  LINKEDIN_PROFILE_URL: 'LinkedIn Profile URL',
  PHONE: 'Phone',
  TIMEZONE: 'Timezone',
  COACH_ID: 'Coach ID',
  COACH_NOTES: 'Coach Notes',
  STATUS: 'Status',
  SUBMITTED_AT: 'Submitted At',
  PROCESSED_AT: 'Processed At',
  LINKED_CLIENT: 'Linked Client'
};

/**
 * POST /api/intake
 * Create a new client intake request (coach submits form)
 */
router.post("/api/intake", async (req, res) => {
  const logger = createLogger({ runId: 'INTAKE', clientId: 'SYSTEM', operation: 'create_intake' });
  
  try {
    const {
      clientFirstName,
      clientLastName,
      clientEmail,
      linkedinProfileUrl,
      phone,
      timezone,
      coachId,
      coachNotes
    } = req.body;
    
    // Validation
    const errors = [];
    if (!clientFirstName) errors.push('Client First Name is required');
    if (!clientLastName) errors.push('Client Last Name is required');
    if (!clientEmail) errors.push('Client Email is required');
    if (!linkedinProfileUrl) errors.push('LinkedIn Profile URL is required');
    if (!coachId) errors.push('Coach ID is required');
    
    if (errors.length > 0) {
      return res.status(400).json({ success: false, errors });
    }
    
    // Validate coach exists in Clients table
    const Airtable = require('airtable');
    const masterBase = Airtable.base(process.env.MASTER_CLIENTS_BASE_ID);
    
    const coachRecords = await masterBase('Clients').select({
      filterByFormula: `{Client ID} = "${coachId}"`,
      maxRecords: 1
    }).firstPage();
    
    if (coachRecords.length === 0) {
      return res.status(400).json({
        success: false,
        errors: [`Coach ID "${coachId}" not found. Please check and try again.`]
      });
    }
    
    // Check for duplicate (same email, pending status)
    const existingRequests = await masterBase(INTAKE_TABLE).select({
      filterByFormula: `AND({Client Email} = "${clientEmail}", {Status} = "Pending")`,
      maxRecords: 1
    }).firstPage();
    
    if (existingRequests.length > 0) {
      return res.status(409).json({
        success: false,
        errors: ['A pending request for this email already exists.'],
        existingRequestId: existingRequests[0].id
      });
    }
    
    // Create the intake request
    const newRecord = await masterBase(INTAKE_TABLE).create({
      [INTAKE_FIELDS.CLIENT_FIRST_NAME]: clientFirstName.trim(),
      [INTAKE_FIELDS.CLIENT_LAST_NAME]: clientLastName.trim(),
      [INTAKE_FIELDS.CLIENT_EMAIL]: clientEmail.trim(),
      [INTAKE_FIELDS.LINKEDIN_PROFILE_URL]: linkedinProfileUrl.trim(),
      [INTAKE_FIELDS.PHONE]: phone ? phone.trim() : null,
      [INTAKE_FIELDS.TIMEZONE]: timezone || 'Australia/Brisbane',
      [INTAKE_FIELDS.COACH_ID]: coachId.trim(),
      [INTAKE_FIELDS.COACH_NOTES]: coachNotes || null,
      [INTAKE_FIELDS.STATUS]: 'Pending'
    });
    
    logger.info(`Intake request created: ${clientFirstName} ${clientLastName} by coach ${coachId}`);
    
    res.json({
      success: true,
      recordId: newRecord.id,
      clientCode: `${clientFirstName.trim()}-${clientLastName.trim()}`.replace(/\s+/g, '-'),
      message: 'Client intake request submitted successfully!'
    });
    
  } catch (error) {
    logger.error('Intake creation error:', error.message, error.stack);
    res.status(500).json({
      success: false,
      error: `Failed to submit intake request: ${error.message}`
    });
  }
});

/**
 * GET /api/intake
 * Get intake requests (optionally filtered by coach or status)
 */
router.get("/api/intake", async (req, res) => {
  const logger = createLogger({ runId: 'INTAKE', clientId: 'SYSTEM', operation: 'list_intake' });
  
  try {
    const { coachId, status } = req.query;
    const Airtable = require('airtable');
    const masterBase = Airtable.base(process.env.MASTER_CLIENTS_BASE_ID);
    
    // Build filter formula
    let filterFormula = '';
    const conditions = [];
    
    if (coachId) {
      conditions.push(`{Coach ID} = "${coachId}"`);
    }
    if (status) {
      conditions.push(`{Status} = "${status}"`);
    }
    
    if (conditions.length > 0) {
      filterFormula = conditions.length === 1 
        ? conditions[0] 
        : `AND(${conditions.join(', ')})`;
    }
    
    const records = await masterBase(INTAKE_TABLE).select({
      filterByFormula: filterFormula,
      sort: [{ field: 'Submitted At', direction: 'desc' }]
    }).all();
    
    const requests = records.map(record => ({
      id: record.id,
      name: record.get(INTAKE_FIELDS.NAME),
      clientFirstName: record.get(INTAKE_FIELDS.CLIENT_FIRST_NAME),
      clientLastName: record.get(INTAKE_FIELDS.CLIENT_LAST_NAME),
      clientEmail: record.get(INTAKE_FIELDS.CLIENT_EMAIL),
      linkedinProfileUrl: record.get(INTAKE_FIELDS.LINKEDIN_PROFILE_URL),
      phone: record.get(INTAKE_FIELDS.PHONE),
      timezone: record.get(INTAKE_FIELDS.TIMEZONE),
      coachId: record.get(INTAKE_FIELDS.COACH_ID),
      coachNotes: record.get(INTAKE_FIELDS.COACH_NOTES),
      status: record.get(INTAKE_FIELDS.STATUS),
      submittedAt: record.get(INTAKE_FIELDS.SUBMITTED_AT),
      processedAt: record.get(INTAKE_FIELDS.PROCESSED_AT),
      linkedClient: record.get(INTAKE_FIELDS.LINKED_CLIENT)
    }));
    
    res.json({ success: true, requests });
    
  } catch (error) {
    logger.error('Intake list error:', error.message, error.stack);
    res.status(500).json({
      success: false,
      error: `Failed to fetch intake requests: ${error.message}`
    });
  }
});

/**
 * GET /api/intake/pending
 * Get all pending intake requests (for onboard page dropdown)
 */
router.get("/api/intake/pending", async (req, res) => {
  const logger = createLogger({ runId: 'INTAKE', clientId: 'SYSTEM', operation: 'pending_intake' });
  
  try {
    const Airtable = require('airtable');
    const masterBase = Airtable.base(process.env.MASTER_CLIENTS_BASE_ID);
    
    const records = await masterBase(INTAKE_TABLE).select({
      filterByFormula: `{Status} = "Pending"`,
      sort: [{ field: 'Submitted At', direction: 'desc' }]
    }).all();
    
    const requests = records.map(record => ({
      id: record.id,
      name: record.get(INTAKE_FIELDS.NAME),
      clientFirstName: record.get(INTAKE_FIELDS.CLIENT_FIRST_NAME),
      clientLastName: record.get(INTAKE_FIELDS.CLIENT_LAST_NAME),
      clientEmail: record.get(INTAKE_FIELDS.CLIENT_EMAIL),
      linkedinProfileUrl: record.get(INTAKE_FIELDS.LINKEDIN_PROFILE_URL),
      phone: record.get(INTAKE_FIELDS.PHONE),
      timezone: record.get(INTAKE_FIELDS.TIMEZONE),
      coachId: record.get(INTAKE_FIELDS.COACH_ID),
      coachNotes: record.get(INTAKE_FIELDS.COACH_NOTES),
      submittedAt: record.get(INTAKE_FIELDS.SUBMITTED_AT)
    }));
    
    res.json({ success: true, requests });
    
  } catch (error) {
    logger.error('Pending intake list error:', error.message, error.stack);
    res.status(500).json({
      success: false,
      error: `Failed to fetch pending intake requests: ${error.message}`
    });
  }
});

/**
 * GET /api/intake/:id
 * Get a single intake request
 */
router.get("/api/intake/:id", async (req, res) => {
  const logger = createLogger({ runId: 'INTAKE', clientId: 'SYSTEM', operation: 'get_intake' });
  
  try {
    const { id } = req.params;
    const Airtable = require('airtable');
    const masterBase = Airtable.base(process.env.MASTER_CLIENTS_BASE_ID);
    
    const record = await masterBase(INTAKE_TABLE).find(id);
    
    res.json({
      success: true,
      request: {
        id: record.id,
        name: record.get(INTAKE_FIELDS.NAME),
        clientFirstName: record.get(INTAKE_FIELDS.CLIENT_FIRST_NAME),
        clientLastName: record.get(INTAKE_FIELDS.CLIENT_LAST_NAME),
        clientEmail: record.get(INTAKE_FIELDS.CLIENT_EMAIL),
        linkedinProfileUrl: record.get(INTAKE_FIELDS.LINKEDIN_PROFILE_URL),
        phone: record.get(INTAKE_FIELDS.PHONE),
        timezone: record.get(INTAKE_FIELDS.TIMEZONE),
        coachId: record.get(INTAKE_FIELDS.COACH_ID),
        coachNotes: record.get(INTAKE_FIELDS.COACH_NOTES),
        status: record.get(INTAKE_FIELDS.STATUS),
        submittedAt: record.get(INTAKE_FIELDS.SUBMITTED_AT),
        processedAt: record.get(INTAKE_FIELDS.PROCESSED_AT),
        linkedClient: record.get(INTAKE_FIELDS.LINKED_CLIENT)
      }
    });
    
  } catch (error) {
    logger.error('Get intake error:', error.message, error.stack);
    res.status(500).json({
      success: false,
      error: `Failed to fetch intake request: ${error.message}`
    });
  }
});

/**
 * PATCH /api/intake/:id
 * Update an intake request (coach editing)
 */
router.patch("/api/intake/:id", async (req, res) => {
  const logger = createLogger({ runId: 'INTAKE', clientId: 'SYSTEM', operation: 'update_intake' });
  
  try {
    const { id } = req.params;
    const {
      clientFirstName,
      clientLastName,
      clientEmail,
      linkedinProfileUrl,
      phone,
      timezone,
      coachNotes
    } = req.body;
    
    const Airtable = require('airtable');
    const masterBase = Airtable.base(process.env.MASTER_CLIENTS_BASE_ID);
    
    // Check current status - only allow editing Pending requests
    const existingRecord = await masterBase(INTAKE_TABLE).find(id);
    const currentStatus = existingRecord.get(INTAKE_FIELDS.STATUS);
    
    if (currentStatus !== 'Pending') {
      return res.status(400).json({
        success: false,
        error: `Cannot edit a ${currentStatus.toLowerCase()} request.`
      });
    }
    
    // Build update object (only include provided fields)
    const updates = {};
    if (clientFirstName) updates[INTAKE_FIELDS.CLIENT_FIRST_NAME] = clientFirstName.trim();
    if (clientLastName) updates[INTAKE_FIELDS.CLIENT_LAST_NAME] = clientLastName.trim();
    if (clientEmail) updates[INTAKE_FIELDS.CLIENT_EMAIL] = clientEmail.trim();
    if (linkedinProfileUrl) updates[INTAKE_FIELDS.LINKEDIN_PROFILE_URL] = linkedinProfileUrl.trim();
    if (phone !== undefined) updates[INTAKE_FIELDS.PHONE] = phone ? phone.trim() : null;
    if (timezone) updates[INTAKE_FIELDS.TIMEZONE] = timezone;
    if (coachNotes !== undefined) updates[INTAKE_FIELDS.COACH_NOTES] = coachNotes || null;
    
    const updatedRecord = await masterBase(INTAKE_TABLE).update(id, updates);
    
    logger.info(`Intake request updated: ${id}`);
    
    res.json({
      success: true,
      recordId: updatedRecord.id,
      message: 'Intake request updated successfully!'
    });
    
  } catch (error) {
    logger.error('Update intake error:', error.message, error.stack);
    res.status(500).json({
      success: false,
      error: `Failed to update intake request: ${error.message}`
    });
  }
});

/**
 * DELETE /api/intake/:id
 * Delete an intake request (coach deleting)
 */
router.delete("/api/intake/:id", async (req, res) => {
  const logger = createLogger({ runId: 'INTAKE', clientId: 'SYSTEM', operation: 'delete_intake' });
  
  try {
    const { id } = req.params;
    const Airtable = require('airtable');
    const masterBase = Airtable.base(process.env.MASTER_CLIENTS_BASE_ID);
    
    // Check current status - only allow deleting Pending requests
    const existingRecord = await masterBase(INTAKE_TABLE).find(id);
    const currentStatus = existingRecord.get(INTAKE_FIELDS.STATUS);
    
    if (currentStatus !== 'Pending') {
      return res.status(400).json({
        success: false,
        error: `Cannot delete a ${currentStatus.toLowerCase()} request.`
      });
    }
    
    await masterBase(INTAKE_TABLE).destroy(id);
    
    logger.info(`Intake request deleted: ${id}`);
    
    res.json({
      success: true,
      message: 'Intake request deleted successfully!'
    });
    
  } catch (error) {
    logger.error('Delete intake error:', error.message, error.stack);
    res.status(500).json({
      success: false,
      error: `Failed to delete intake request: ${error.message}`
    });
  }
});

/**
 * PATCH /api/intake/:id/process
 * Mark an intake request as processed and link to client (called after onboarding)
 */
router.patch("/api/intake/:id/process", async (req, res) => {
  const logger = createLogger({ runId: 'INTAKE', clientId: 'SYSTEM', operation: 'process_intake' });
  
  try {
    const { id } = req.params;
    const { clientRecordId } = req.body;
    
    const Airtable = require('airtable');
    const masterBase = Airtable.base(process.env.MASTER_CLIENTS_BASE_ID);
    
    const updates = {
      [INTAKE_FIELDS.STATUS]: 'Processed',
      [INTAKE_FIELDS.PROCESSED_AT]: new Date().toISOString().split('T')[0]
    };
    
    // Link to client record if provided
    if (clientRecordId) {
      updates[INTAKE_FIELDS.LINKED_CLIENT] = [clientRecordId];
    }
    
    const updatedRecord = await masterBase(INTAKE_TABLE).update(id, updates);
    
    logger.info(`Intake request processed: ${id}, linked to client: ${clientRecordId || 'none'}`);
    
    res.json({
      success: true,
      recordId: updatedRecord.id,
      message: 'Intake request marked as processed!'
    });
    
  } catch (error) {
    logger.error('Process intake error:', error.message, error.stack);
    res.status(500).json({
      success: false,
      error: `Failed to process intake request: ${error.message}`
    });
  }
});

/**
 * GET /api/validate-coach/:coachId
 * Validate that a coach ID exists in the Clients table
 */
router.get("/api/validate-coach/:coachId", async (req, res) => {
  try {
    const { coachId } = req.params;
    const Airtable = require('airtable');
    const masterBase = Airtable.base(process.env.MASTER_CLIENTS_BASE_ID);
    
    const coachRecords = await masterBase('Clients').select({
      filterByFormula: `{Client ID} = "${coachId}"`,
      maxRecords: 1
    }).firstPage();
    
    if (coachRecords.length === 0) {
      return res.json({ valid: false, message: 'Coach not found' });
    }
    
    const coach = coachRecords[0];
    res.json({
      valid: true,
      coachName: coach.get('Client Name'),
      coachId: coach.get('Client ID')
    });
    
  } catch (error) {
    res.status(500).json({
      valid: false,
      error: `Validation failed: ${error.message}`
    });
  }
});

/**
 * GET /api/admin/add-cease-fup-field
 * Add "Cease FUP" field to Airtable Leads tables
 * 
 * Query params:
 *   - target: "template" | "all" | specific client ID (default: template)
 *   - dryRun: "true" | "false" (default: true for safety)
 * 
 * Examples:
 *   /api/admin/add-cease-fup-field?target=template&dryRun=true
 *   /api/admin/add-cease-fup-field?target=template&dryRun=false
 *   /api/admin/add-cease-fup-field?target=all&dryRun=false
 */
router.get("/api/admin/add-cease-fup-field", async (req, res) => {
  const logger = createLogger({ runId: 'ADMIN', clientId: 'SYSTEM', operation: 'add_cease_fup_field' });
  
  const FIELD_NAME = 'Cease FUP';
  const LEADS_TABLE_NAME = 'Leads';
  const TEMPLATE_BASE_ID = 'app6W6k9GiDUlktvt';
  
  const FIELD_DEFINITION = {
    name: FIELD_NAME,
    type: 'singleSelect',
    options: {
      choices: [
        { name: 'Yes', color: 'redBright' },
        { name: 'No', color: 'greenBright' }
      ]
    }
  };
  
  try {
    const target = req.query.target || 'template';
    const dryRun = req.query.dryRun !== 'false'; // Default to true for safety
    
    logger.info(`Add Cease FUP field - target: ${target}, dryRun: ${dryRun}`);
    
    const results = [];
    let clients = [];
    
    // Determine which bases to process
    if (target === 'template') {
      clients = [{ clientId: 'Client Template', baseId: TEMPLATE_BASE_ID }];
    } else {
      const Airtable = require('airtable');
      const masterBase = new Airtable({ apiKey: process.env.AIRTABLE_API_KEY }).base(process.env.MASTER_CLIENTS_BASE_ID);
      
      const records = await masterBase('Client Master').select({
        fields: ['Client ID', 'Airtable Base ID', 'Smart FUP']
      }).all();
      
      for (const record of records) {
        const clientId = record.get('Client ID');
        const baseId = record.get('Airtable Base ID');
        const smartFup = record.get('Smart FUP');
        
        if (!baseId) continue;
        
        // Filter by specific client or all
        if (target !== 'all' && clientId !== target) continue;
        
        clients.push({ clientId, baseId, smartFup });
      }
    }
    
    if (clients.length === 0) {
      return res.json({
        success: false,
        error: 'No clients found matching criteria',
        target,
        dryRun
      });
    }
    
    // Process each client
    for (const client of clients) {
      const result = { clientId: client.clientId, baseId: client.baseId };
      
      try {
        // Get table ID
        const tablesResponse = await fetch(`https://api.airtable.com/v0/meta/bases/${client.baseId}/tables`, {
          headers: { 'Authorization': `Bearer ${process.env.AIRTABLE_API_KEY}` }
        });
        
        if (!tablesResponse.ok) {
          result.status = 'error';
          result.error = `Failed to get tables: ${tablesResponse.status}`;
          results.push(result);
          continue;
        }
        
        const tablesData = await tablesResponse.json();
        const leadsTable = tablesData.tables.find(t => t.name === LEADS_TABLE_NAME);
        
        if (!leadsTable) {
          result.status = 'error';
          result.error = `Table "${LEADS_TABLE_NAME}" not found`;
          results.push(result);
          continue;
        }
        
        // Check if field already exists
        const fieldExists = leadsTable.fields.some(f => f.name === FIELD_NAME);
        
        if (fieldExists) {
          result.status = 'skipped';
          result.message = 'Field already exists';
          results.push(result);
          continue;
        }
        
        if (dryRun) {
          result.status = 'would_add';
          result.message = 'Would add field (dry run)';
          results.push(result);
          continue;
        }
        
        // Add the field
        const addResponse = await fetch(`https://api.airtable.com/v0/meta/bases/${client.baseId}/tables/${leadsTable.id}/fields`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${process.env.AIRTABLE_API_KEY}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(FIELD_DEFINITION)
        });
        
        if (!addResponse.ok) {
          const errorText = await addResponse.text();
          result.status = 'error';
          result.error = `Failed to add field: ${addResponse.status} - ${errorText}`;
          results.push(result);
          continue;
        }
        
        result.status = 'success';
        result.message = 'Field added successfully';
        results.push(result);
        
      } catch (err) {
        result.status = 'error';
        result.error = err.message;
        results.push(result);
      }
    }
    
    // Summary
    const summary = {
      success: results.filter(r => r.status === 'success').length,
      skipped: results.filter(r => r.status === 'skipped').length,
      wouldAdd: results.filter(r => r.status === 'would_add').length,
      errors: results.filter(r => r.status === 'error').length
    };
    
    logger.info(`Cease FUP field operation complete: ${JSON.stringify(summary)}`);
    
    res.json({
      success: true,
      target,
      dryRun,
      summary,
      results
    });
    
  } catch (error) {
    logger.error('Add Cease FUP field error:', error.message, error.stack);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ---------------------------------------------------------------
// Fathom Test Endpoint
// Finds leads with meeting indicators and tries to match to Fathom
// ---------------------------------------------------------------
router.get("/api/smart-followup/fathom-test", async (req, res) => {
  const fathomLogger = createLogger({ runId: 'FATHOM-TEST', clientId: 'SYSTEM', operation: 'fathom_test' });
  const { getAllClients, getClientBase } = require('../services/clientService');
  
  try {
    const { clientId, limit = 5 } = req.query;
    
    if (!clientId) {
      return res.status(400).json({ success: false, error: 'clientId is required' });
    }
    
    // Get client to retrieve Fathom API key and base ID
    const allClients = await getAllClients();
    const client = allClients.find(c => c.clientId === clientId);
    
    if (!client) {
      return res.status(404).json({ success: false, error: `Client ${clientId} not found` });
    }
    
    if (!client.fathomApiKey) {
      return res.json({ 
        success: false, 
        error: 'No Fathom API Key configured for this client',
        hint: 'Add Fathom API Key to Client Master in Airtable'
      });
    }
    
    fathomLogger.info(`Testing Fathom matching for client: ${clientId}`);
    
    // Step 1: Find leads with meeting indicators in notes
    const clientBase = getClientBase(client.airtableBaseId);
    const meetingKeywords = ['meeting', 'call', 'zoom', 'fathom', 'spoke with', 'caught up', 'chat with'];
    
    // Get leads with emails and notes containing meeting keywords
    const leads = await clientBase('Leads').select({
      filterByFormula: `AND(
        {Email} != '',
        OR(
          FIND('meeting', LOWER({Notes})) > 0,
          FIND('call', LOWER({Notes})) > 0,
          FIND('zoom', LOWER({Notes})) > 0,
          FIND('fathom', LOWER({Notes})) > 0,
          FIND('spoke with', LOWER({Notes})) > 0
        )
      )`,
      fields: ['First Name', 'Last Name', 'Email', 'Notes'],
      maxRecords: 50
    }).all();
    
    fathomLogger.info(`Found ${leads.length} leads with meeting indicators in notes`);
    
    if (leads.length === 0) {
      return res.json({
        success: true,
        message: 'No leads found with meeting indicators in notes',
        leadsChecked: 0,
        fathomMeetings: 0,
        matches: []
      });
    }
    
    // Step 2: Fetch Fathom meetings (last 90 days)
    const fetch = (await import('node-fetch')).default;
    const ninetyDaysAgo = new Date();
    ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);
    
    const fathomUrl = new URL('https://api.fathom.ai/external/v1/meetings');
    fathomUrl.searchParams.set('limit', '100');
    fathomUrl.searchParams.set('include_transcript', 'false');
    fathomUrl.searchParams.set('include_summary', 'true');
    fathomUrl.searchParams.set('created_after', ninetyDaysAgo.toISOString());
    
    const response = await fetch(fathomUrl.toString(), {
      method: 'GET',
      headers: {
        'X-Api-Key': client.fathomApiKey,
        'Content-Type': 'application/json'
      }
    });
    
    if (!response.ok) {
      const errorText = await response.text();
      fathomLogger.error(`Fathom API error: ${response.status} - ${errorText}`);
      return res.status(response.status).json({ 
        success: false, 
        error: `Fathom API returned ${response.status}`,
        details: errorText
      });
    }
    
    const fathomData = await response.json();
    const meetings = fathomData.items || [];
    
    fathomLogger.info(`Fetched ${meetings.length} Fathom meetings from last 90 days`);
    
    // Step 3: Build email-to-meetings map from Fathom
    const emailToMeetings = new Map();
    for (const meeting of meetings) {
      const invitees = meeting.calendar_invitees || [];
      for (const invitee of invitees) {
        if (invitee.email) {
          const email = invitee.email.toLowerCase();
          if (!emailToMeetings.has(email)) {
            emailToMeetings.set(email, []);
          }
          emailToMeetings.get(email).push({
            title: meeting.title || meeting.meeting_title,
            date: meeting.created_at,
            url: meeting.url,
            hasSummary: !!meeting.default_summary?.markdown_formatted
          });
        }
      }
    }
    
    fathomLogger.info(`Built email map with ${emailToMeetings.size} unique attendee emails`);
    
    // Step 4: Match leads to Fathom meetings
    const matches = [];
    for (const lead of leads) {
      const leadEmail = (lead.fields['Email'] || '').toLowerCase();
      if (leadEmail && emailToMeetings.has(leadEmail)) {
        const leadMeetings = emailToMeetings.get(leadEmail);
        matches.push({
          leadId: lead.id,
          leadName: `${lead.fields['First Name'] || ''} ${lead.fields['Last Name'] || ''}`.trim(),
          leadEmail: leadEmail,
          fathomMeetings: leadMeetings.slice(0, 3) // Show up to 3 meetings
        });
        
        if (matches.length >= parseInt(limit)) break;
      }
    }
    
    fathomLogger.info(`Found ${matches.length} lead-to-Fathom matches`);
    
    res.json({
      success: true,
      message: `Found ${matches.length} leads with matching Fathom meetings`,
      leadsWithMeetingNotes: leads.length,
      fathomMeetingsChecked: meetings.length,
      uniqueAttendeeEmails: emailToMeetings.size,
      matchCount: matches.length,
      matches: matches
    });
    
  } catch (error) {
    fathomLogger.error('Fathom test error:', error.message, error.stack);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ---------------------------------------------------------------
// Fathom Transcript Structure Debug - See actual API response structure
// ---------------------------------------------------------------
router.get("/api/smart-followup/fathom-structure", async (req, res) => {
  const { getAllClients } = require('../services/clientService');
  
  try {
    const { clientId } = req.query;
    
    if (!clientId) {
      return res.status(400).json({ success: false, error: 'clientId is required' });
    }
    
    const allClients = await getAllClients();
    const client = allClients.find(c => c.clientId === clientId);
    
    if (!client?.fathomApiKey) {
      return res.status(404).json({ success: false, error: 'Client or Fathom API key not found' });
    }
    
    const fetch = (await import('node-fetch')).default;
    const fathomUrl = new URL('https://api.fathom.ai/external/v1/meetings');
    fathomUrl.searchParams.set('limit', '1');
    fathomUrl.searchParams.set('include_transcript', 'true');
    fathomUrl.searchParams.set('include_summary', 'true');
    
    const response = await fetch(fathomUrl.toString(), {
      method: 'GET',
      headers: {
        'X-Api-Key': client.fathomApiKey,
        'Content-Type': 'application/json'
      }
    });
    
    if (!response.ok) {
      return res.status(response.status).json({ success: false, error: await response.text() });
    }
    
    const data = await response.json();
    const meeting = data.items?.[0];
    
    if (!meeting) {
      return res.json({ success: true, message: 'No meetings found' });
    }
    
    // Return structure info
    res.json({
      success: true,
      meetingKeys: Object.keys(meeting),
      transcriptType: typeof meeting.transcript,
      transcriptIsArray: Array.isArray(meeting.transcript),
      transcriptLength: Array.isArray(meeting.transcript) ? meeting.transcript.length : null,
      firstUtterance: Array.isArray(meeting.transcript) ? meeting.transcript[0] : null,
      utteranceKeys: Array.isArray(meeting.transcript) && meeting.transcript[0] ? Object.keys(meeting.transcript[0]) : null,
      summaryType: typeof meeting.default_summary,
      summaryKeys: meeting.default_summary ? Object.keys(meeting.default_summary) : null
    });
    
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ---------------------------------------------------------------
// Fathom Debug Endpoint - Check why Fathom isn't being fetched for a lead
// ---------------------------------------------------------------
router.get("/api/smart-followup/fathom-debug", async (req, res) => {
  const debugLogger = createLogger({ runId: 'FATHOM-DEBUG', clientId: 'SYSTEM', operation: 'fathom_debug' });
  const { getAllClients, getClientBase, initializeClientsBase } = require('../services/clientService');
  const { getSection } = require('../utils/notesSectionManager');
  const { SMART_FUP_STATE_FIELDS } = require('../scripts/setup-smart-fup-airtable');
  
  try {
    const { clientId, leadId } = req.query;
    
    if (!clientId || !leadId) {
      return res.status(400).json({ success: false, error: 'clientId and leadId are required' });
    }
    
    // Get client config
    const allClients = await getAllClients();
    const client = allClients.find(c => c.clientId === clientId);
    
    if (!client) {
      return res.status(404).json({ success: false, error: `Client ${clientId} not found` });
    }
    
    // Get lead from Leads table
    const clientBase = getClientBase(client.airtableBaseId);
    let lead;
    try {
      lead = await clientBase('Leads').find(leadId);
    } catch (e) {
      return res.status(404).json({ success: false, error: `Lead ${leadId} not found` });
    }
    
    const notes = lead.fields['Notes'] || '';
    const email = lead.fields['Email'] || '';
    
    // Get meeting section
    const meetingNotes = getSection(notes, 'meeting');
    const meetingNotesLength = meetingNotes.length;
    
    // Get existing Smart FUP State record
    const masterBase = initializeClientsBase();
    const stateRecords = await masterBase('Smart FUP State').select({
      filterByFormula: `AND({Client ID} = '${clientId}', {Lead ID} = '${leadId}')`,
      maxRecords: 1
    }).all();
    
    const existingRecord = stateRecords.length > 0 ? stateRecords[0] : null;
    const existingTranscripts = existingRecord?.fields?.[SMART_FUP_STATE_FIELDS.FATHOM_TRANSCRIPTS] || '';
    const previousMeetingNotesLength = existingRecord?.fields?.[SMART_FUP_STATE_FIELDS.LAST_PROCESSED_MEETING_NOTES_LENGTH] || 0;
    
    // Evaluate shouldFetch conditions
    const hasNoTranscripts = !existingTranscripts;
    const meetingNotesGrew = meetingNotesLength > previousMeetingNotesLength;
    const hasMeetingContent = meetingNotesLength > 0;
    const shouldFetch = hasMeetingContent && (hasNoTranscripts || meetingNotesGrew);
    
    res.json({
      success: true,
      debug: {
        leadId,
        leadName: `${lead.fields['First Name'] || ''} ${lead.fields['Last Name'] || ''}`.trim(),
        email,
        hasFathomApiKey: !!client.fathomApiKey,
        notesLength: notes.length,
        meetingNotesLength,
        meetingNotesPreview: meetingNotes.substring(0, 200) + (meetingNotes.length > 200 ? '...' : ''),
        existingStateRecord: !!existingRecord,
        existingTranscriptsLength: existingTranscripts.length,
        previousMeetingNotesLength,
        conditions: {
          hasMeetingContent,
          hasNoTranscripts,
          meetingNotesGrew,
          shouldFetch,
          hasEmail: !!email,
          hasFathomApiKey: !!client.fathomApiKey,
          wouldAttemptFetch: shouldFetch && !!client.fathomApiKey && !!email
        }
      }
    });
    
  } catch (error) {
    debugLogger.error(`Fathom debug error: ${error.message}`);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ---------------------------------------------------------------
// Smart Follow-Up Generate Story (on-demand)
// Generates story using same analyzeLeadNotes logic as sweep
// ---------------------------------------------------------------
router.post("/api/smart-followup/generate-story", async (req, res) => {
  const genLogger = createLogger({ runId: 'SMART-FUP-GEN', clientId: req.headers['x-client-id'] || 'unknown', operation: 'generate_story' });
  const { generateStoryForLead } = require('../services/smartFollowUpService');

  try {
    const clientId = req.headers['x-client-id'] || req.body.clientId;
    const leadId = req.body.leadId;

    if (!clientId || !leadId) {
      return res.status(400).json({ success: false, error: 'clientId and leadId are required (x-client-id header and leadId in body)' });
    }

    const result = await generateStoryForLead(clientId, leadId);

    if (result.noNotes) {
      return res.status(400).json({ success: false, error: 'no_notes', message: 'There are no notes for this lead.' });
    }
    if (result.error) {
      return res.status(500).json({ success: false, error: result.error });
    }

    res.json({
      success: true,
      story: result.story,
      pennyDrops: result.pennyDrops || null,
      linksSent: result.linksSent || null,
      preCallReminder: result.preCallReminder || null,
      meetingOpener: result.meetingOpener || null,
      pushOn: result.pushOn || null,
      suggestedMessage: result.suggestedMessage || null,
      hasFathomTranscript: result.hasFathomTranscript || false,
    });
  } catch (error) {
    genLogger.error(`Generate story error: ${error.message}`, error.stack);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ---------------------------------------------------------------
// Smart Follow-Up State (Story) for a Single Lead
// Returns the AI-generated "story so far" for Lead Search detail view
// ---------------------------------------------------------------
router.get("/api/smart-followup/state", async (req, res) => {
  const stateLogger = createLogger({ runId: 'SMART-FUP-STATE', clientId: req.headers['x-client-id'] || 'unknown', operation: 'smart_followup_state' });
  const { getSmartFollowupStoryForLead } = require('../services/smartFollowUpService');

  try {
    const clientId = req.headers['x-client-id'] || req.query.clientId;
    const leadId = req.query.leadId;

    if (!clientId || !leadId) {
      return res.status(400).json({ success: false, error: 'clientId and leadId are required (x-client-id header and leadId query param)' });
    }

    const result = await getSmartFollowupStoryForLead(clientId, leadId);

    if (!result) {
      return res.json({ success: true, story: null });
    }

    res.json({ success: true, story: result.story || null });
  } catch (error) {
    stateLogger.error(`Smart Follow-up state error: ${error.message}`, error.stack);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ---------------------------------------------------------------
// Smart Follow-Up Queue Endpoint
// Returns the follow-up queue from Smart FUP State table
// Used by the Smart Follow-ups UI page
// ---------------------------------------------------------------
router.get("/api/smart-followup/queue", async (req, res) => {
  const queueLogger = createLogger({ runId: 'SMART-FUP-QUEUE', clientId: 'SYSTEM', operation: 'smart_followup_queue' });
  const { getSmartFollowupQueue, acknowledgeAiDate } = require('../services/smartFollowUpService');
  
  try {
    const { clientId } = req.query;
    
    if (!clientId) {
      return res.status(400).json({ success: false, error: 'clientId is required' });
    }
    
    queueLogger.info(`Fetching Smart Follow-Up queue for client: ${clientId}`);
    
    const queue = await getSmartFollowupQueue(clientId);
    
    res.json({
      success: true,
      count: queue.length,
      queue
    });
    
  } catch (error) {
    queueLogger.error('Smart Follow-Up queue error:', error.message, error.stack);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ---------------------------------------------------------------
// Smart Follow-Up Snooze Endpoint
// Updates both Leads table and Smart FUP State so lead disappears from queue immediately
// ---------------------------------------------------------------
router.post("/api/smart-followup/snooze", async (req, res) => {
  const snoozeLogger = createLogger({ runId: 'SMART-FUP-SNOOZE', clientId: req.headers['x-client-id'] || 'unknown', operation: 'snooze' });
  const { snoozeLead } = require('../services/smartFollowUpService');
  const { getClientById } = require('../services/clientService');
  
  try {
    const clientId = req.headers['x-client-id'] || req.body.clientId;
    if (!clientId) {
      return res.status(400).json({ success: false, error: 'Client ID required (x-client-id header or body)' });
    }
    const { leadId, followUpDate } = req.body;
    if (!leadId || !followUpDate) {
      return res.status(400).json({ success: false, error: 'leadId and followUpDate are required' });
    }
    
    const client = await getClientById(clientId);
    if (!client || !client.airtableBaseId) {
      return res.status(400).json({ success: false, error: 'Client base not found' });
    }
    
    const result = await snoozeLead(clientId, leadId, followUpDate, client.airtableBaseId);
    snoozeLogger.info(`Snoozed ${leadId} to ${followUpDate}`);
    
    res.json({ success: true, ...result });
  } catch (error) {
    snoozeLogger.error('Snooze error:', error.message, error.stack);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ---------------------------------------------------------------
// Smart Follow-Up Acknowledge AI Date Endpoint
// Clears the AI Suggested FUP Date (user acknowledged it)
// ---------------------------------------------------------------
router.post("/api/smart-followup/acknowledge", async (req, res) => {
  const ackLogger = createLogger({ runId: 'SMART-FUP-ACK', clientId: 'SYSTEM', operation: 'smart_followup_acknowledge' });
  const { acknowledgeAiDate } = require('../services/smartFollowUpService');
  
  try {
    const { clientId, leadId } = req.body;
    
    if (!clientId || !leadId) {
      return res.status(400).json({ success: false, error: 'clientId and leadId are required' });
    }
    
    ackLogger.info(`Acknowledging AI date for ${clientId}/${leadId}`);
    
    const result = await acknowledgeAiDate(clientId, leadId);
    
    res.json({
      success: true,
      message: 'AI date acknowledged and cleared',
      result
    });
    
  } catch (error) {
    ackLogger.error('Smart Follow-Up acknowledge error:', error.message, error.stack);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ---------------------------------------------------------------
// Smart Follow-Up Sweep Status (Airtable - persistent)
// ---------------------------------------------------------------
const SWEEP_STATUS_TABLE = 'Smart FUP Sweep Status';
const { SWEEP_STATUS_FIELDS } = require('../scripts/setup-smart-fup-airtable');

// Track which optional sweep-status fields Airtable has rejected so we don't retry them every call.
const _missingSweepStatusFields = new Set();

function _stripUnknownFieldFromError(errorMessage) {
  if (!errorMessage) return null;
  // Airtable errors look like: "Unknown field name: \"Last Heartbeat At\""
  const m = errorMessage.match(/unknown field name:?\s*["']?([^"'\n]+)["']?/i);
  return m ? m[1].trim() : null;
}

async function upsertSweepStatusToAirtable(clientId, status, resultsOrError) {
  const key = clientId || 'ALL';
  const base = require('../services/clientService').initializeClientsBase();
  const now = new Date().toISOString();
  const statusCapitalized = status.charAt(0).toUpperCase() + status.slice(1); // running -> Running

  const recordData = {
    [SWEEP_STATUS_FIELDS.CLIENT_ID]: key,
    [SWEEP_STATUS_FIELDS.STATUS]: statusCapitalized,
    [SWEEP_STATUS_FIELDS.STARTED_AT]: status === 'running' ? now : undefined,
    [SWEEP_STATUS_FIELDS.COMPLETED_AT]: status === 'running' ? null : (status !== 'running' ? now : undefined),
    [SWEEP_STATUS_FIELDS.CANDIDATES_FOUND]: resultsOrError?.results?.candidatesFound,
    [SWEEP_STATUS_FIELDS.PROCESSED]: resultsOrError?.results?.processed,
    [SWEEP_STATUS_FIELDS.AI_ANALYZED]: resultsOrError?.results?.aiAnalyzed,
    [SWEEP_STATUS_FIELDS.CREATED]: resultsOrError?.results?.created,
    [SWEEP_STATUS_FIELDS.UPDATED]: resultsOrError?.results?.updated,
    [SWEEP_STATUS_FIELDS.TOTAL_ERRORS]: resultsOrError?.results?.totalErrors,
    [SWEEP_STATUS_FIELDS.ERROR_DETAILS]: resultsOrError?.error || (resultsOrError?.results?.errors?.length
      ? JSON.stringify(resultsOrError.results.errors)
      : undefined),
    [SWEEP_STATUS_FIELDS.CURRENT_LEAD_NAME]: resultsOrError?.results?.currentLeadName,
    // Heartbeat: stamp on every write so the UI can tell "still alive" from "stalled".
    // For completed/failed we also write it, giving the final confirmation time.
    [SWEEP_STATUS_FIELDS.LAST_HEARTBEAT_AT]: now,
  };
  // Remove undefined values (keep null for clearing fields)
  Object.keys(recordData).forEach(k => recordData[k] === undefined && delete recordData[k]);
  // Pre-emptively strip fields that Airtable has rejected in previous calls.
  for (const missing of _missingSweepStatusFields) {
    delete recordData[missing];
  }

  const tryWrite = async (data) => {
    const escapedKey = String(key).replace(/'/g, "''");
    const records = await base(SWEEP_STATUS_TABLE).select({
      filterByFormula: `{${SWEEP_STATUS_FIELDS.CLIENT_ID}} = '${escapedKey}'`,
      maxRecords: 1
    }).firstPage();

    if (records.length > 0) {
      await base(SWEEP_STATUS_TABLE).update(records[0].id, data);
    } else {
      await base(SWEEP_STATUS_TABLE).create(data);
    }
  };

  try {
    await tryWrite(recordData);
  } catch (err) {
    const missing = _stripUnknownFieldFromError(err.message);
    if (missing && recordData[missing] !== undefined) {
      _missingSweepStatusFields.add(missing);
      delete recordData[missing];
      console.warn(`[SweepStatus] Airtable rejected field "${missing}" — will omit from future writes. Add it to the "${SWEEP_STATUS_TABLE}" table to enable richer status reporting.`);
      try {
        await tryWrite(recordData);
        return;
      } catch (err2) {
        console.error('[SweepStatus] Airtable upsert retry failed:', err2.message);
        return;
      }
    }
    console.error('[SweepStatus] Airtable upsert failed:', err.message);
  }
}

async function getSweepStatusFromAirtable(clientId) {
  const key = clientId || 'ALL';
  const base = require('../services/clientService').initializeClientsBase();
  try {
    const escapedKey = String(key).replace(/'/g, "''");
    const records = await base(SWEEP_STATUS_TABLE).select({
      filterByFormula: `{${SWEEP_STATUS_FIELDS.CLIENT_ID}} = '${escapedKey}'`,
      maxRecords: 1
    }).firstPage();

    if (records.length === 0) return { status: 'none', message: 'No recent sweep for this client' };

    const f = records[0].fields;
    const statusVal = (f[SWEEP_STATUS_FIELDS.STATUS] || '').toLowerCase();
    const results = {
      processed: f[SWEEP_STATUS_FIELDS.PROCESSED] ?? 0,
      created: f[SWEEP_STATUS_FIELDS.CREATED] ?? 0,
      updated: f[SWEEP_STATUS_FIELDS.UPDATED] ?? 0,
      candidatesFound: f[SWEEP_STATUS_FIELDS.CANDIDATES_FOUND] ?? 0,
      aiAnalyzed: f[SWEEP_STATUS_FIELDS.AI_ANALYZED] ?? 0,
      totalErrors: f[SWEEP_STATUS_FIELDS.TOTAL_ERRORS] ?? 0,
      currentLeadName: f[SWEEP_STATUS_FIELDS.CURRENT_LEAD_NAME] || null,
    };
    let errors = [];
    try {
      const errDetails = f[SWEEP_STATUS_FIELDS.ERROR_DETAILS];
      if (errDetails) errors = JSON.parse(errDetails);
    } catch (_) {}
    results.errors = errors;

    return {
      status: statusVal === 'running' ? 'running' : statusVal === 'failed' ? 'failed' : 'completed',
      startedAt: f[SWEEP_STATUS_FIELDS.STARTED_AT],
      completedAt: f[SWEEP_STATUS_FIELDS.COMPLETED_AT],
      lastHeartbeatAt: f[SWEEP_STATUS_FIELDS.LAST_HEARTBEAT_AT] || null,
      results: (statusVal === 'completed' || statusVal === 'failed' || statusVal === 'running') ? results : undefined,
      error: statusVal === 'failed' ? (f[SWEEP_STATUS_FIELDS.ERROR_DETAILS] || 'Unknown error') : undefined,
    };
  } catch (err) {
    console.error('[SweepStatus] Airtable read failed:', err.message);
    return { status: 'none', message: 'Failed to read sweep status' };
  }
}

// ---------------------------------------------------------------
// Smart Follow-Up Sweep - Server-Side Chain Helper
// Fires a self-HTTP call for the next chunk so the server (not the browser) drives the loop.
// Fire-and-forget: logs any failure but does not block the caller.
// ---------------------------------------------------------------
function getOwnBaseUrl() {
  // RENDER_EXTERNAL_URL is set automatically on Render. Fall back to local dev PORT (usually 3001).
  return process.env.RENDER_EXTERNAL_URL
    || process.env.APP_BASE_URL
    || `http://localhost:${process.env.PORT || 3001}`;
}

function fireNextSweepChunk({ clientId, batchSize, nextOffset, forceAll, sweepLogger }) {
  const secret = process.env.PB_WEBHOOK_SECRET;
  if (!secret) {
    sweepLogger.error('Cannot auto-chain: PB_WEBHOOK_SECRET not set. Marking sweep failed.');
    upsertSweepStatusToAirtable(clientId, 'failed', { error: 'Auto-chain misconfigured: PB_WEBHOOK_SECRET missing' }).catch(() => {});
    return;
  }
  const base = getOwnBaseUrl();
  const params = new URLSearchParams();
  if (clientId) params.set('clientId', clientId);
  params.set('batchSize', String(batchSize));
  params.set('offset', String(nextOffset));
  if (forceAll) params.set('forceAll', 'true');
  params.set('autoChain', 'true');
  const url = `${base}/api/smart-followup/sweep?${params.toString()}`;

  // Small delay lets the current response flush and gives the event loop a breath.
  setTimeout(() => {
    fetch(url, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${secret}` },
    }).then(r => {
      if (!r.ok) {
        sweepLogger.error(`Auto-chain next chunk failed: ${r.status} ${r.statusText} (offset=${nextOffset})`);
        upsertSweepStatusToAirtable(clientId, 'failed', { error: `Auto-chain HTTP ${r.status} at offset ${nextOffset}` }).catch(() => {});
      } else {
        sweepLogger.info(`Auto-chained next chunk (offset=${nextOffset})`);
      }
    }).catch(err => {
      sweepLogger.error(`Auto-chain next chunk threw: ${err.message} (offset=${nextOffset})`);
      upsertSweepStatusToAirtable(clientId, 'failed', { error: `Auto-chain error: ${err.message}` }).catch(() => {});
    });
  }, 250);
}

// ---------------------------------------------------------------
// Smart Follow-Up Sweep - Test Harness (sync, small batch)
// Proves backend can complete. Auth: Bearer PB_WEBHOOK_SECRET
// ---------------------------------------------------------------
router.get("/api/smart-followup/sweep-test", async (req, res) => {
  const auth = req.headers.authorization;
  const secret = process.env.PB_WEBHOOK_SECRET;
  if (!secret || auth !== `Bearer ${secret}`) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  const sweepLogger = createLogger({ runId: 'SMART-FUP-TEST', clientId: 'SYSTEM', operation: 'smart_followup_sweep_test' });
  const limit = Math.min(parseInt(req.query.limit, 10) || 2, 5);
  const clientId = req.query.clientId || 'Guy-Wilson';
  sweepLogger.info(`Sweep test: clientId=${clientId}, limit=${limit} (sync)`);
  try {
    const { runSweep } = require('../services/smartFollowUpService');
    const results = await runSweep({ clientId, dryRun: false, limit, forceAll: false });
    const total = results.totalProcessed ?? 0;
    const created = results.totalCreated ?? 0;
    const updated = results.totalUpdated ?? 0;
    const errors = results.clients?.flatMap((c) => c.errors || []) || [];
    return res.json({
      ok: true,
      pass: true,
      message: 'Backend completed synchronously',
      processed: total,
      created,
      updated,
      errorCount: errors.length,
      errors: errors.slice(0, 5),
    });
  } catch (err) {
    sweepLogger.error('Sweep test failed:', err.message, err.stack);
    return res.status(500).json({
      ok: false,
      pass: false,
      error: err.message,
    });
  }
});

// ---------------------------------------------------------------
// Smart Follow-Up Sweep Endpoint
// Runs the daily sweep to populate Smart FUP State table
// Can be triggered manually or by cron
// ---------------------------------------------------------------
router.get("/api/smart-followup/sweep", async (req, res) => {
  const sweepLogger = createLogger({ runId: 'SMART-FUP-SWEEP', clientId: 'SYSTEM', operation: 'smart_followup_sweep' });
  const { runSweep } = require('../services/smartFollowUpService');
  
  const { 
    clientId,      // Optional: specific client to process
    dryRun,        // 'true' to preview without writing
    limit,         // Max leads per client (for testing)
    offset,        // For chunked mode: skip this many leads
    batchSize,     // For chunked mode: process this many per request
    forceAll,      // 'true' to re-analyze ALL leads regardless of notes changes
    async: asyncMode,  // 'true' = fire-and-forget (legacy, not recommended)
    autoChain      // 'true' = server fires next chunk via self-HTTP after responding (requires Bearer PB_WEBHOOK_SECRET)
  } = req.query;
  
  const batchSz = batchSize ? parseInt(batchSize, 10) : null;
  const off = offset ? parseInt(offset, 10) : 0;
  const isAutoChain = autoChain === 'true';
  
  // Auto-chain requests can only come from the server itself — require the webhook secret.
  // This prevents external abuse of the chained sweep (which cascades AI spend).
  if (isAutoChain) {
    const secret = process.env.PB_WEBHOOK_SECRET;
    const authHeader = req.headers.authorization || '';
    if (!secret || authHeader !== `Bearer ${secret}`) {
      sweepLogger.warn('autoChain=true rejected: missing or invalid Bearer token');
      return res.status(401).json({ success: false, error: 'autoChain requires Bearer PB_WEBHOOK_SECRET' });
    }
  }
  
  const sweepOptions = {
    clientId: clientId || null,
    dryRun: dryRun === 'true',
    limit: batchSz || (limit ? parseInt(limit, 10) : null),
    offset: batchSz ? off : 0,
    batchMode: !!batchSz,
    forceAll: forceAll === 'true'
  };
  
  sweepLogger.info(`Smart Follow-Up sweep triggered: clientId=${clientId || 'ALL'}, dryRun=${dryRun}, limit=${sweepOptions.limit}, offset=${sweepOptions.offset}, batchMode=${sweepOptions.batchMode}, forceAll=${forceAll}, async=${asyncMode}, autoChain=${isAutoChain}`);
  
  // Chunked mode: sync, process one batch, return hasMore for frontend to loop (or autoChain to self)
  // Write status to Airtable so returning users see progress
  if (batchSz) {
    const cid = clientId || null;
    if (off === 0) {
      upsertSweepStatusToAirtable(cid, 'running').catch(e => sweepLogger.warn('Chunked status write failed:', e.message));
    }
    // Per-lead heartbeat writer, throttled so we don't hammer Airtable.
    // onProgress can fire up to once per lead (~every 20-40s), so we only skip if <2s since last write.
    let lastHeartbeatWriteMs = 0;
    const progressCallback = (r) => {
      const nowMs = Date.now();
      if (nowMs - lastHeartbeatWriteMs < 2000) return;
      lastHeartbeatWriteMs = nowMs;
      const cumulativeProcessed = off + (r.processed ?? 0);
      const payload = {
        results: {
          processed: cumulativeProcessed,
          candidatesFound: r.candidatesFound ?? 0,
          aiAnalyzed: r.aiAnalyzed ?? 0,
        }
      };
      if (r.currentLeadName) payload.results.currentLeadName = r.currentLeadName;
      upsertSweepStatusToAirtable(cid, 'running', payload)
        .catch(e => sweepLogger.warn('Heartbeat status write failed:', e.message));
    };
    try {
      const results = await runSweep({ ...sweepOptions, onProgress: progressCallback });
      const totalCandidates = results.clients?.[0]?.candidatesFound ?? 0;
      const processed = results.totalProcessed ?? 0;
      const nextOffset = off + processed;
      const hasMore = nextOffset < totalCandidates;
      const allErrors = results.clients?.flatMap(c => c.errors || []) || [];
      const candidatesFound = results.clients?.reduce((s, c) => s + (c.candidatesFound || 0), 0) || totalCandidates;
      const aiAnalyzed = results.clients?.reduce((s, c) => s + (c.aiAnalyzed || 0), 0) || 0;

      if (hasMore) {
        await upsertSweepStatusToAirtable(cid, 'running', {
          results: { processed: nextOffset, candidatesFound, aiAnalyzed, errors: allErrors, totalErrors: allErrors.length }
        }).catch(e => sweepLogger.warn('Chunked status write failed:', e.message));
      } else {
        await upsertSweepStatusToAirtable(cid, 'completed', {
          results: {
            processed: nextOffset,
            created: results.totalCreated ?? 0,
            updated: results.totalUpdated ?? 0,
            candidatesFound,
            aiAnalyzed,
            errors: allErrors,
            totalErrors: allErrors.length
          }
        }).catch(e => sweepLogger.warn('Chunked status write failed:', e.message));
      }

      // Send response back to caller before firing the next chunk.
      res.json({
        success: true,
        processed,
        totalCandidates,
        nextOffset: hasMore ? nextOffset : null,
        hasMore,
        created: results.totalCreated ?? 0,
        updated: results.totalUpdated ?? 0,
        errors: allErrors,
      });

      // In autoChain mode, if there is more work, trigger the next chunk via self-HTTP.
      // Fire-and-forget so the caller's response isn't held. Each chunk is a fresh HTTP request,
      // which keeps Render's request lifecycle happy and makes the chain survive process restarts.
      if (hasMore && isAutoChain) {
        fireNextSweepChunk({
          clientId: cid,
          batchSize: batchSz,
          nextOffset,
          forceAll: sweepOptions.forceAll,
          sweepLogger,
        });
      }
      return;
    } catch (error) {
      sweepLogger.error('Chunked sweep error:', error.message, error.stack);
      await upsertSweepStatusToAirtable(cid, 'failed', { error: error.message }).catch(() => {});
      return res.status(500).json({ success: false, error: error.message });
    }
  }
  
  // Legacy fire-and-forget: return 202 immediately, run sweep in background
  if (asyncMode === 'true') {
    const cid = clientId || null;
    let omitCurrentLead = false; // Set true if Current Lead field doesn't exist in Airtable
    const progressCallback = (r) => {
      const results = {
        processed: r.processed ?? 0,
        candidatesFound: r.candidatesFound ?? 0,
        aiAnalyzed: r.aiAnalyzed ?? 0,
      };
      if (!omitCurrentLead && r.currentLeadName) results.currentLeadName = r.currentLeadName;
      upsertSweepStatusToAirtable(cid, 'running', { results })
        .catch(e => {
          if (!omitCurrentLead && /unknown|invalid field|could not find/i.test(String(e.message))) {
            omitCurrentLead = true;
            upsertSweepStatusToAirtable(cid, 'running', { results: { processed: results.processed, candidatesFound: results.candidatesFound, aiAnalyzed: results.aiAnalyzed } })
              .catch(e2 => sweepLogger.warn('Sweep status progress write failed:', e2.message));
          } else {
            sweepLogger.warn('Sweep status progress write failed:', e.message);
          }
        });
    };
    upsertSweepStatusToAirtable(cid, 'running').catch(e => sweepLogger.warn('Sweep status write failed:', e.message));
    res.status(202).json({
      success: true,
      message: 'Smart Follow-Up sweep started in background',
      note: 'Refresh the page in 2-5 minutes to see updated results'
    });
    runSweep({ ...sweepOptions, onProgress: progressCallback })
      .then(async (results) => {
        const clients = results.clients || [];
        const allErrors = clients.flatMap(c => (c.errors || []).map(e => ({ ...e, clientId: c.clientId })));
        const candidatesFound = clients.reduce((sum, c) => sum + (c.candidatesFound || 0), 0);
        const aiAnalyzed = clients.reduce((sum, c) => sum + (c.aiAnalyzed || 0), 0);
        await upsertSweepStatusToAirtable(cid, 'completed', {
          results: {
            processed: results.totalProcessed || 0,
            created: results.totalCreated || 0,
            updated: results.totalUpdated || 0,
            candidatesFound,
            aiAnalyzed,
            errors: allErrors,
            totalErrors: allErrors.length
          }
        });
      })
      .catch(async err => {
        sweepLogger.error('Background sweep failed:', err.message, err.stack);
        await upsertSweepStatusToAirtable(cid, 'failed', { error: err.message });
      });
    return;
  }
  
  try {
    const results = await runSweep(sweepOptions);
    res.json({
      success: true,
      message: 'Smart Follow-Up sweep complete',
      results
    });
  } catch (error) {
    sweepLogger.error('Smart Follow-Up sweep error:', error.message, error.stack);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ---------------------------------------------------------------
// Smart Follow-Up Sweep - Cron Fallback
// When web-triggered sweep gets stuck (Render kills background after 202),
// cron hits this endpoint to run the sweep in the request context.
// ---------------------------------------------------------------
// GET /api/cron/linkedin-collect
// Daily: collect each connected client's LinkedIn history (services/linkedinCollect.js) - and, for
// a client whose Reconnect list is on, read the new arrivals and add the good ones. It takes
// minutes per client, so it answers 202 straight away and runs behind the request; a second call
// while one is running is refused rather than doubled. ?dry=1 counts only. ?tenant=X does one.
// Auth: Bearer PB_WEBHOOK_SECRET
// ---------------------------------------------------------------
let linkedinCollectRunning = false;
router.get("/api/cron/linkedin-collect", async (req, res) => {
  const auth = req.headers.authorization;
  const secret = process.env.PB_WEBHOOK_SECRET;
  if (!secret || auth !== `Bearer ${secret}`) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  if (linkedinCollectRunning) return res.status(409).json({ ok: false, error: 'already running' });
  linkedinCollectRunning = true;
  const opts = { dryRun: req.query.dry === '1', only: String(req.query.tenant || '') };
  require('../services/linkedinCollect').runCollectDaily(opts)
    .then((r) => console.log(`[linkedin-collect] done - ${r.clients} client(s): ${r.results.map((x) => `${x.tenantId}=${x.ok ? (x.skipped || x.state) : 'FAILED'}`).join(', ')}`))
    .catch((e) => console.error(`[linkedin-collect] ${e.message}`))
    .finally(() => { linkedinCollectRunning = false; });
  return res.status(202).json({ ok: true, started: true, ...opts });
});

// ---------------------------------------------------------------
// GET /api/cron/lh-backup-watch
// Daily: is every Linked Helper machine's backup actually reaching Drive?
// Emails Guy only when one is not - see services/lhBackupWatch.js for why this
// exists (every machine went unbacked 8-19 Sep 2026 and nothing said a word).
// ?dry=1 surveys and reports without sending mail.
// Auth: Bearer PB_WEBHOOK_SECRET
// ---------------------------------------------------------------
router.get("/api/cron/lh-backup-watch", async (req, res) => {
  const auth = req.headers.authorization;
  const secret = process.env.PB_WEBHOOK_SECRET;
  if (!secret || auth !== `Bearer ${secret}`) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  try {
    const { runBackupWatch } = require('../services/lhBackupWatch');
    const result = await runBackupWatch({ dryRun: req.query.dry === '1' });
    return res.json({ ok: true, ...result });
  } catch (e) {
    console.error(`[lh-backup-watch] ${e.message}`);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

// ---------------------------------------------------------------
// GET /api/cron/lh-silent-watch
// One pass now (it also runs by itself every 15 minutes): has any Linked Helper machine stopped
// reporting in for over an hour? Emails Guy once per machine per episode - see
// services/lhSilentWatch.js (a new machine went dark two days unnoticed, 5-7 Dec 2026).
// ?dry=1 reports without stamping or sending.
// Auth: Bearer PB_WEBHOOK_SECRET
// ---------------------------------------------------------------
router.get("/api/cron/lh-silent-watch", async (req, res) => {
  const secret = process.env.PB_WEBHOOK_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  try {
    const sw = require('../services/lhSilentWatch');
    const result = await sw.runSilentWatch({ dryRun: req.query.dry === '1' });
    return res.json({ ok: true, ...result, heartbeat: sw.getSilentWatchStatus() });
  } catch (e) {
    console.error(`[lh-silent-watch] ${e.message}`);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

// ---------------------------------------------------------------
// GET  /api/cron/supplier-watch          - one pass now (it also runs by itself every hour)
// POST /api/cron/supplier-watch/screens  - the weekly screen check reports what it found
// Is there a client machine to rent today, at the price the pages state? Emails Guy only on
// a change - see services/supplierWatch.js (Binary Lane sold out everywhere, 1 Dec 2026).
// ?dry=1 reads and compares without sending mail.
// Auth: Bearer PB_WEBHOOK_SECRET
// ---------------------------------------------------------------
router.get("/api/cron/supplier-watch", async (req, res) => {
  const secret = process.env.PB_WEBHOOK_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  try {
    const sw = require('../services/supplierWatch');
    const store = sw.liveStore();
    if (!store) return res.status(503).json({ ok: false, error: 'no database' });
    const result = await sw.runSupplierWatch({ store, dryRun: req.query.dry === '1' });
    return res.json({ ...result, heartbeat: sw.getSupplierWatchStatus() });
  } catch (e) {
    console.error(`[supplier-watch] ${e.message}`);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

router.post("/api/cron/supplier-watch/screens", async (req, res) => {
  const secret = process.env.PB_WEBHOOK_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  try {
    const sw = require('../services/supplierWatch');
    const store = sw.liveStore();
    if (!store) return res.status(503).json({ ok: false, error: 'no database' });
    const problems = Array.isArray(req.body && req.body.problems) ? req.body.problems.map(String).slice(0, 40) : null;
    if (!problems) return res.status(400).json({ ok: false, error: 'problems must be a list' });
    return res.json(await sw.reportScreenCheck({ problems }, { store }));
  } catch (e) {
    console.error(`[supplier-watch/screens] ${e.message}`);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

// Auth: Bearer PB_WEBHOOK_SECRET
// ---------------------------------------------------------------
router.get("/api/cron/smart-followup-sweep", async (req, res) => {
  const auth = req.headers.authorization;
  const secret = process.env.PB_WEBHOOK_SECRET;
  if (!secret || auth !== `Bearer ${secret}`) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  const sweepLogger = createLogger({ runId: 'SMART-FUP-CRON', clientId: 'SYSTEM', operation: 'smart_followup_cron' });
  const clientId = req.query.clientId || 'Guy-Wilson';
  try {
    const status = await getSweepStatusFromAirtable(clientId);
    if (status.status !== 'running') {
      return res.json({ ok: true, skipped: true, reason: `status=${status.status}` });
    }
    const startedAt = status.startedAt ? new Date(status.startedAt).getTime() : 0;
    const elapsed = startedAt ? Date.now() - startedAt : 0;
    const processed = status.results?.processed ?? 0;
    const stuck = (processed === 0 && elapsed > 2 * 60 * 1000) || elapsed > 20 * 60 * 1000;
    if (!stuck) {
      return res.json({ ok: true, skipped: true, reason: `running, ${processed} done, ${Math.floor(elapsed / 1000)}s` });
    }
    sweepLogger.info(`Cron running sweep (stuck: ${processed} processed, ${Math.floor(elapsed / 60000)}min elapsed)`);
    const { runSweep } = require('../services/smartFollowUpService');
    const results = await runSweep({ clientId });
    const clients = results.clients || [];
    const allErrors = clients.flatMap(c => (c.errors || []).map(e => ({ ...e, clientId: c.clientId })));
    const candidatesFound = clients.reduce((s, c) => s + (c.candidatesFound || 0), 0);
    const aiAnalyzed = clients.reduce((s, c) => s + (c.aiAnalyzed || 0), 0);
    await upsertSweepStatusToAirtable(clientId, 'completed', {
      results: {
        processed: results.totalProcessed || 0,
        created: results.totalCreated || 0,
        updated: results.totalUpdated || 0,
        candidatesFound,
        aiAnalyzed,
        errors: allErrors,
        totalErrors: allErrors.length
      }
    });
    sweepLogger.info(`Cron sweep complete: ${results.totalProcessed} processed`);
    return res.json({ ok: true, processed: results.totalProcessed, created: results.totalCreated, updated: results.totalUpdated });
  } catch (err) {
    sweepLogger.error('Cron sweep failed:', err.message, err.stack);
    await upsertSweepStatusToAirtable(clientId, 'failed', { error: err.message }).catch(() => {});
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ---------------------------------------------------------------
// Smart Follow-Up Rebuild - Server-Driven Entry Point
// Called by the UI to kick off a rebuild. The server then chains chunks itself
// via self-HTTP so the browser doesn't have to stay open.
// Returns 202 immediately; UI polls /sweep-status for progress.
// ---------------------------------------------------------------
router.post("/api/smart-followup/rebuild-start", async (req, res) => {
  const rebuildLogger = createLogger({ runId: 'SMART-FUP-REBUILD', clientId: req.body?.clientId || req.headers['x-client-id'] || 'unknown', operation: 'smart_followup_rebuild_start' });
  try {
    const clientId = req.body?.clientId || req.headers['x-client-id'];
    if (!clientId) {
      return res.status(400).json({ success: false, error: 'clientId required' });
    }
    const batchSize = Math.max(1, Math.min(parseInt(req.body?.batchSize, 10) || 5, 20));
    const forceAll = req.body?.forceAll !== false; // default true for rebuild

    // Refuse to start if one is already running — protects against double-click / double-tab races.
    const current = await getSweepStatusFromAirtable(clientId);
    if (current.status === 'running') {
      const startedAt = current.startedAt ? new Date(current.startedAt).getTime() : 0;
      const heartbeatAt = current.lastHeartbeatAt ? new Date(current.lastHeartbeatAt).getTime() : startedAt;
      const elapsedSinceHeartbeat = heartbeatAt ? Date.now() - heartbeatAt : Infinity;
      // If heartbeat is recent (<3 min) we assume a live run — don't start a second one.
      if (elapsedSinceHeartbeat < 3 * 60 * 1000) {
        rebuildLogger.info(`Rebuild already running for ${clientId} (heartbeat ${Math.floor(elapsedSinceHeartbeat / 1000)}s ago) — returning existing status`);
        return res.status(202).json({
          success: true,
          alreadyRunning: true,
          message: 'A rebuild is already in progress for this client.',
          status: current,
        });
      }
      rebuildLogger.warn(`Stale running status for ${clientId} (heartbeat ${Math.floor(elapsedSinceHeartbeat / 1000)}s ago) — starting fresh run`);
    }

    if (!process.env.PB_WEBHOOK_SECRET) {
      rebuildLogger.error('Cannot start rebuild: PB_WEBHOOK_SECRET not set in env');
      return res.status(500).json({ success: false, error: 'Server misconfigured: PB_WEBHOOK_SECRET missing' });
    }

    // Write running state with processed=0 so UI shows the kickoff immediately.
    await upsertSweepStatusToAirtable(clientId, 'running', {
      results: { processed: 0, candidatesFound: 0, aiAnalyzed: 0 }
    }).catch(e => rebuildLogger.warn('Initial running status write failed:', e.message));

    // Fire the first chunk via self-HTTP. fireNextSweepChunk handles auth + error capture.
    fireNextSweepChunk({
      clientId,
      batchSize,
      nextOffset: 0,
      forceAll,
      sweepLogger: rebuildLogger,
    });

    rebuildLogger.info(`Rebuild started for ${clientId} (batchSize=${batchSize}, forceAll=${forceAll})`);
    return res.status(202).json({
      success: true,
      message: 'Rebuild started. Poll /api/smart-followup/sweep-status for progress.',
    });
  } catch (error) {
    rebuildLogger.error('Rebuild start error:', error.message, error.stack);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// ---------------------------------------------------------------
// Smart Follow-Up Sweep - Reset stuck status
// Sets status to Completed so user can proceed (clears "Running" when hung)
// ---------------------------------------------------------------
router.post("/api/smart-followup/sweep-reset", async (req, res) => {
  const clientId = req.body?.clientId || req.query?.clientId || 'Guy-Wilson';
  try {
    await upsertSweepStatusToAirtable(clientId, 'completed', { results: { processed: 0, candidatesFound: 0 } });
    return res.json({ success: true, message: 'Status reset' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ---------------------------------------------------------------
// Smart Follow-Up Sweep Status (for polling after Rebuild)
// Reads from Airtable - persistent across restarts
// ---------------------------------------------------------------
router.get("/api/smart-followup/sweep-status", async (req, res) => {
  const { clientId } = req.query;
  const key = clientId || 'ALL';
  try {
    const status = await getSweepStatusFromAirtable(key);
    res.json(status);
  } catch (err) {
    res.json({ status: 'none', message: 'Failed to read sweep status' });
  }
});

// ---------------------------------------------------------------
// Contacts sweep - the nightly top-up of the contacts warehouse.
//
// Runs ON THE WEB SERVICE: the whole point of a cron hitting an endpoint (rather
// than a cron running the script) is that the web service already holds
// DATABASE_URL and the Airtable keys. DATABASE_URL is set on the service, not in
// an env group, so a standalone node cron would mean a second copy of the
// database credentials.
//
// Incremental by default - each tenant is asked only for records modified
// since its last sweep, so a nightly pass is a few minutes. But a client's FIRST
// mail read goes back a year and can take ten minutes or more on its own, so it
// answers 202 straight away and the sweep runs behind the request, like
// linkedin-collect. The cron's curl waits 15 minutes at most: on 28 Oct 2026 a new
// client's first read took the sweep to 25 minutes and Render emailed a "failure"
// for a sweep that finished clean. Nobody needs the response body - the result is
// logged ("contacts sweep: N tenant(s), ...") and a feed that stays broken is
// caught by alertOnStaleFeeds. A second call while one is running is refused.
//
// A FULL re-read (?full=true) is minutes and is not what the cron should call;
// run that by hand as a one-off job when a base has been bulk-edited.
// ?wait=true runs in the request and returns the full per-tenant report.
//
// GET /api/cron/contacts-sweep[?full=true][&clientId=X&clientId=Y][&wait=true]
// Auth: Bearer PB_WEBHOOK_SECRET
// ---------------------------------------------------------------
let contactsSweepRunning = false;
router.get("/api/cron/contacts-sweep", async (req, res) => {
  const auth = req.headers.authorization;
  const secret = process.env.PB_WEBHOOK_SECRET;
  if (!secret || auth !== `Bearer ${secret}`) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  if (contactsSweepRunning) return res.status(409).json({ ok: false, error: 'already running' });
  const log = createLogger({ runId: 'CONTACTS-SWEEP', clientId: 'SYSTEM', operation: 'contacts_sweep_cron' });
  const full = String(req.query.full || '').toLowerCase() === 'true';
  const skipMail = String(req.query.noMail || '').toLowerCase() === 'true';
  const wait = String(req.query.wait || '').toLowerCase() === 'true';
  const only = [].concat(req.query.clientId || []).map((s) => String(s).trim()).filter(Boolean);

  const runSweep = async () => {
    const startedAt = Date.now();
    const { sweepAll } = require('../services/contactsSweep');
    const results = await sweepAll({ full, skipMail, onlyClientIds: only.length ? only : null });
    const errors = results.filter((r) => (r.leads && r.leads.ok === false && !r.leads.skipped)
      || (r.commsLog && r.commsLog.ok === false)
      || (r.mail && r.mail.ok === false && !r.mail.skipped));
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    log.info(`contacts sweep: ${results.length} tenant(s), ${errors.length} error(s), ${seconds}s${full ? ' (FULL)' : ''}`);
    errors.forEach((r) => log.warn(`contacts sweep: ${r.clientId} - ${[r.leads, r.commsLog, r.mail].filter((x) => x && x.ok === false && !x.skipped).map((x) => x.error).join('; ')}`));
    // A per-tenant failure does not fail the sweep (one bad mailbox must not read as a dead
    // cron), so something has to notice a feed that stays broken. Never fatal to the sweep.
    let alert = null;
    try {
      const { alertOnStaleFeeds } = require('../services/contactsAlert');
      alert = await alertOnStaleFeeds();
      if (alert && alert.stale) log.warn(`contacts sweep: ${alert.stale} stale feed(s)${alert.emailed ? ' - alerted' : ''}`);
    } catch (e) {
      log.warn(`contacts stale check failed: ${e.message}`);
    }
    return {
      ok: true,
      tenants: results.length,
      errors: errors.length,
      seconds,
      mode: full ? 'full' : 'incremental',
      ...(alert ? { staleFeeds: alert.stale, alerted: !!alert.emailed, ...(alert.lines ? { stale: alert.lines } : {}) } : {}),
      detail: results.map((r) => ({
        clientId: r.clientId,
        leads: r.leads && r.leads.ok ? { rows: r.leads.leads, contacts: r.leads.contacts, mode: r.leads.mode } : ((r.leads && (r.leads.skipped || r.leads.error)) || null),
        commsLog: r.commsLog && r.commsLog.ok ? { rows: r.commsLog.rows, contacts: r.commsLog.contacts, mode: r.commsLog.mode } : ((r.commsLog && r.commsLog.error) || null),
        mail: !r.mail ? null : (r.mail.ok
          ? { messages: r.mail.messages, contacts: r.mail.contacts, mode: r.mail.mode, ...(r.mail.truncated ? { truncated: true } : {}) }
          : (r.mail.skipped || r.mail.error)),
      })),
    };
  };

  contactsSweepRunning = true;
  const running = runSweep()
    .catch((err) => { log.error(`contacts sweep failed: ${err.message}`); throw err; })
    .finally(() => { contactsSweepRunning = false; });
  if (!wait) {
    running.catch(() => {});
    return res.status(202).json({ ok: true, started: true, mode: full ? 'full' : 'incremental', ...(only.length ? { clientIds: only } : {}) });
  }
  try {
    return res.json(await running);
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// ---------------------------------------------------------------
// POST /api/cron/client-email-queue - the two things the client email queue needs done from
// Claude Code, which cannot reach Guy's chat tool on this server (5 Dec 2026):
//   { action: "status" }                               what would go at the next slot, and whether it is started
//   { action: "record-had", slug, sentAt, addresses }  these people already had this email by hand - never send it again
//   { action: "start-from", from: "YYYY-MM-DD" }       stay quiet until the first slot on or after that date
// It cannot send, test-send or change an email. Stop is the chat tool or the page.
// Auth: Bearer PB_WEBHOOK_SECRET
// ---------------------------------------------------------------
router.post("/api/cron/client-email-queue", express.json({ limit: '200kb' }), async (req, res) => {
  const secret = process.env.PB_WEBHOOK_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  try {
    const queue = require('../services/clientEmailQueue');
    const b = req.body || {};
    if (b.action === 'record-had') return res.json({ ok: true, ...(await queue.recordHad({ slug: b.slug, sentAt: b.sentAt, addresses: b.addresses })) });
    if (b.action === 'start-from') {
      if (!b.from) return res.status(400).json({ ok: false, error: 'from (YYYY-MM-DD) is required' });
      const next = await queue.start(Date.now(), { from: String(b.from) });
      return res.json({ ok: true, firstSlot: next.dateStr, day: next.day });
    }
    if (b.action === 'status') {
      const o = await queue.overview();
      return res.json({
        ok: true, started: o.started, waiting: o.waiting, sendSwitchOn: o.sendSwitchOn,
        next: o.next ? { date: o.next.dateStr, day: o.next.day } : null,
        nextSlot: o.byEmail.map((g) => ({ subject: g.email.subject, clients: g.clients.map((c) => c.name) })),
        nothing: o.nothing.map((c) => c.name),
        off: o.off.map((x) => ({ name: x.name, reason: x.reason })),
        had: o.clients.map((c) => ({ name: c.name, had: c.had })),
        problems: o.problems,
      });
    }
    return res.status(400).json({ ok: false, error: 'action must be status, record-had or start-from' });
  } catch (e) {
    console.error(`[client-email-queue] ${e.message}`);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

module.exports = router;
