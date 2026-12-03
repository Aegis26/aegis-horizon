import app from "./app";
import { logger } from "./lib/logger";
import { startWorkflowScheduler } from "./services/workflow";
import { startReportScheduler } from "./services/reportScheduler";
import { startWebhookScheduler } from "./services/webhooks";
import { ensureOrganizationDeletionLedgerSchema } from "./lib/organizationDeletionSchema";
import { ensureAccountDeletionSchema } from "./lib/accountDeletionSchema";
import { ensureWindowSessionSchema } from "./lib/windowSessionSchema";
import { ensureContactSchema } from "./lib/contactSchema";
import { ensureCommissionSchema } from "./lib/commissionSchema";
import { ensureOrgUserDisplayNameSchema } from "./lib/orgUserDisplayNameSchema";
import { startAccountDeletionRecovery } from "./services/accountDeletion";
import { ensureInboundLeadSchema } from "./lib/inboundLeadSchema";
import { ensureExternalApiSchema } from "./lib/externalApiSchema";
import { startInboundLeadRetention } from "./services/inboundLeadRetention";
import { runLeadRadarDataFixes } from "./services/leadRadarDataFixes";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

await ensureOrganizationDeletionLedgerSchema();
await ensureAccountDeletionSchema();
await ensureWindowSessionSchema();
await ensureContactSchema();
await ensureCommissionSchema();
await ensureOrgUserDisplayNameSchema();
await ensureInboundLeadSchema();
await ensureExternalApiSchema();
await runLeadRadarDataFixes();

startWorkflowScheduler();
startReportScheduler();
startWebhookScheduler();
startInboundLeadRetention();

app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");
  startAccountDeletionRecovery();
});
