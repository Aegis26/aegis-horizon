import { and, eq, sql } from "drizzle-orm";
import { db, leads, accounts, auditEvents, type Lead } from "@workspace/db";
import { appendAuditEvent } from "./audit";
import { logger } from "../lib/logger";
import { separateProvenance, syncLeadToLinkedAccount, linkedAccountId } from "./inboundLeads";

/**
 * One-time, user-approved repairs to specific existing Lead Radar records.
 * Each fix is guarded by exact identity checks, runs at most once (ledger),
 * and stores the lead's prior metadata in the ledger so it can be reverted.
 * It never creates leads or Accounts.
 */
type DataFix = {
  id: string;
  leadId: string;
  externalId: string;
  company: string;
  /** Values the user confirmed; stored fields must match before they are used. */
  expected: { email: string; phone: string };
};

const FIXES: DataFix[] = [{
  id: "lead-radar-heritage-pediatrics-contact-sync-2026-12-03",
  leadId: "455796ae-11b0-4e1d-9627-7d154316f99d",
  externalId: "3cfa7d1b-45b9-49cf-b4f8-e4545734859e",
  company: "Heritage Pediatrics PLLC",
  expected: { email: "hello@heritagepediatrics.com", phone: "+12108042301" },
}];

const URL_ONLY_LINE = /^\s*(?:(?:sources?|url|link|verified(?: via| at| on)?|via|ref(?:erence)?)\s*[:\-–]?\s*)?(?:<)?https?:\/\/\S+(?:>)?\s*$/i;
const digits = (v: unknown) => (typeof v === "string" ? v.replace(/\D/g, "") : "");

/** Removes Radar-generated URL-only lines from the note; every other line is kept verbatim. */
export function cleanRadarNote(note: string) {
  const kept: string[] = [];
  const moved: string[] = [];
  for (const line of note.split("\n")) (URL_ONLY_LINE.test(line) ? moved : kept).push(line);
  return { note: kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd(), moved: moved.map((l) => l.trim()) };
}

function shape(lead: Lead) {
  const radar = ((lead.metadata ?? {}) as { leadRadar?: Record<string, unknown> }).leadRadar ?? {};
  const points = Array.isArray(radar.talking_points) ? (radar.talking_points as string[]) : [];
  const note = typeof radar.note === "string" ? radar.note : "";
  return {
    status: lead.status, assigned: !!lead.assignedToUserId, convertedOpportunity: !!lead.convertedOpportunityId,
    radarAccountLinked: !!radar.account_id,
    radarFields: ["contact_name", "contact_email", "contact_phone", "website", "city", "state", "source_url"]
      .filter((k) => typeof radar[k] === "string" && (radar[k] as string).trim()),
    leadEmail: !!lead.email, leadPhone: !!lead.phone,
    talkingPoints: points.length, talkingPointsWithUrls: points.filter((p) => /https?:\/\//i.test(p)).length,
    noteLines: note.split("\n").length, noteUrlLines: note.split("\n").filter((l) => URL_ONLY_LINE.test(l)).length,
    metadataKeys: Object.keys((lead.metadata ?? {}) as object),
  };
}

async function runFix(fix: DataFix) {
  const orgId = process.env.INBOUND_LEADS_ORG_ID;
  if (!orgId) return { skipped: "intake organization not configured" };
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`inbound-leads:${orgId}`}, 0))`);
    const done = await tx.execute(sql`select 1 from lead_radar_data_fixes where id = ${fix.id}`);
    if (done.rows.length) return { skipped: "already applied" };
    const [lead] = await tx.select().from(leads).where(and(eq(leads.orgId, orgId), eq(leads.id, fix.leadId))).for("update");
    if (!lead) return { skipped: "lead not found in intake organization" };
    const metadata = (lead.metadata ?? {}) as Record<string, unknown>;
    const radar = (metadata.leadRadar ?? {}) as Record<string, unknown>;
    if (radar.external_id !== fix.externalId || (lead.company ?? radar.company_name) !== fix.company) {
      return { skipped: "identity mismatch", before: shape(lead) };
    }
    const before = shape(lead);

    // Structured fields only. Fall back to the lead's own stored email/phone
    // only when they equal the values the user confirmed for this record.
    const radarFills: Record<string, string> = {};
    if (!radar.contact_email && lead.email?.trim().toLowerCase() === fix.expected.email) radarFills.contact_email = lead.email.trim();
    if (!radar.contact_phone && digits(lead.phone) === digits(fix.expected.phone)) radarFills.contact_phone = lead.phone!.trim();

    const points = Array.isArray(radar.talking_points) ? (radar.talking_points as string[]) : [];
    const { talking_points, provenance } = separateProvenance(points);
    const cleaned = typeof radar.note === "string" ? cleanRadarNote(radar.note) : { note: radar.note, moved: [] as string[] };
    const priorProvenance = Array.isArray(radar.provenance) ? (radar.provenance as string[]) : [];
    const mergedProvenance = [...new Set([...priorProvenance, ...provenance, ...cleaned.moved])];

    await tx.execute(sql`select set_config('aegis.lead_radar_enrichment', 'on', true)`);
    const [updated] = await tx.update(leads).set({
      metadata: { ...metadata, leadRadar: {
        ...radar, ...radarFills, talking_points, note: cleaned.note,
        ...(mergedProvenance.length ? { provenance: mergedProvenance } : {}),
      } },
    }).where(and(eq(leads.orgId, orgId), eq(leads.id, lead.id))).returning();

    const accountId = await linkedAccountId(tx, orgId, updated);
    const sync = accountId ? await syncLeadToLinkedAccount(tx, orgId, updated) : null;
    const result = {
      before, leadFieldsAdded: Object.keys(radarFills),
      talkingPointsMovedToProvenance: provenance.length, noteLinesMovedToProvenance: cleaned.moved.length,
      accountId, sync, skipped: accountId ? undefined : "no linked Account; nothing created",
    };
    await tx.execute(sql`insert into lead_radar_data_fixes (id, lead_id, prior_metadata, result)
      values (${fix.id}, ${lead.id}, ${JSON.stringify(metadata)}::jsonb, ${JSON.stringify(result)}::jsonb)`);
    return result;
  });
}

/**
 * Approved 2026-12-03: put the Heritage Pediatrics lead back in the Queued
 * view. Changes only status, assignee, active flag and queue bookkeeping;
 * name/contact/company fields and the external ID are left untouched. A link
 * to an Account that is gone or outside the tenant is dropped (kept in the
 * ledger) so the next claim re-matches safely. Converted leads are not touched.
 */
const RESTORE = {
  id: "lead-radar-heritage-pediatrics-restore-queued-2026-12-03",
  leadId: "455796ae-11b0-4e1d-9627-7d154316f99d",
  externalId: "3cfa7d1b-45b9-49cf-b4f8-e4545734859e",
  company: "Heritage Pediatrics PLLC",
};

async function restoreToQueue() {
  const orgId = process.env.INBOUND_LEADS_ORG_ID;
  if (!orgId) return { skipped: "intake organization not configured" };
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`inbound-leads:${orgId}`}, 0))`);
    if ((await tx.execute(sql`select 1 from lead_radar_data_fixes where id = ${RESTORE.id}`)).rows.length) return { skipped: "already applied" };
    // Look across tenants only to report scope; never modify another tenant's row.
    const [lead] = await tx.select().from(leads).where(eq(leads.id, RESTORE.leadId)).for("update");
    if (!lead) return { skipped: "lead not found" };
    const metadata = (lead.metadata ?? {}) as Record<string, unknown>;
    const radar = (metadata.leadRadar ?? {}) as Record<string, unknown>;
    const queue = (metadata.leadQueue ?? null) as Record<string, unknown> | null;
    const linkedId = typeof radar.account_id === "string" ? radar.account_id : null;
    const [account] = linkedId ? await tx.select({ orgId: accounts.orgId, isActive: accounts.isActive })
      .from(accounts).where(eq(accounts.id, linkedId)) : [];
    const contactCount = linkedId ? Number((await tx.execute(sql`select count(*)::int c from contacts
      where account_id = ${linkedId} and org_id = ${orgId} and is_active`)).rows[0]?.c ?? 0) : null;
    const history = await tx.select({ action: auditEvents.action, at: auditEvents.createdAt, actor: auditEvents.actorUserId })
      .from(auditEvents).where(and(eq(auditEvents.entityType, "lead"), eq(auditEvents.entityId, lead.id)))
      .orderBy(auditEvents.createdAt);
    const before = {
      tenantMatchesIntakeOrg: lead.orgId === orgId, externalIdMatches: radar.external_id === RESTORE.externalId,
      company: lead.company, status: lead.status, assigned: !!lead.assignedToUserId, isActive: lead.isActive,
      convertedOpportunity: !!lead.convertedOpportunityId, hasQueueMetadata: !!queue,
      queueKeys: queue ? Object.keys(queue) : [], dismissReason: queue?.dismissReason ?? null, worked: queue?.worked ?? null,
      linkedAccount: linkedId ? { id: linkedId, exists: !!account, sameTenant: account?.orgId === orgId,
        isActive: account?.isActive ?? null, activeContacts: contactCount } : null,
      leadFieldsPresent: (["firstName", "lastName", "email", "phone", "title", "state"] as const).filter((k) => lead[k]),
      radarFieldsPresent: Object.keys(radar).filter((k) => radar[k] !== null && radar[k] !== ""),
      auditHistory: history.map((h) => ({ action: h.action, at: h.at, byUser: !!h.actor })),
      updatedAt: lead.updatedAt,
    };
    if (lead.orgId !== orgId || radar.external_id !== RESTORE.externalId || lead.company !== RESTORE.company) {
      return { skipped: "identity or tenant mismatch", before };
    }
    if (lead.convertedOpportunityId) return { skipped: "lead was converted to an opportunity", before };
    const dropLink = !!linkedId && !(account && account.orgId === orgId && account.isActive);
    const { account_id: _a, contact_id: _c, ...unlinked } = radar;
    const { assignedAt: _t, dismissReason: _d, ...restQueue } = queue ?? {};
    const [updated] = await tx.update(leads).set({
      status: "queued", assignedToUserId: null, isActive: true,
      metadata: { ...metadata, leadRadar: dropLink ? unlinked : radar,
        leadQueue: { ...restQueue, queuedAt: new Date().toISOString(), worked: false } },
    }).where(and(eq(leads.orgId, orgId), eq(leads.id, lead.id))).returning();
    await appendAuditEvent({
      orgId, actorUserId: null, entityType: "lead", entityId: lead.id, action: "lead.queue.return",
      metadata: { assigneeId: null, reason: null, restoredBy: "approved data fix" },
    }, tx);
    const result = { before, after: { status: updated.status, assigned: !!updated.assignedToUserId, isActive: updated.isActive,
      externalIdPreserved: ((updated.metadata as { leadRadar?: { external_id?: string } }).leadRadar?.external_id) === RESTORE.externalId,
      droppedStaleAccountLink: dropLink } };
    await tx.execute(sql`insert into lead_radar_data_fixes (id, lead_id, prior_metadata, result)
      values (${RESTORE.id}, ${lead.id}, ${JSON.stringify({ row: { status: lead.status, assignedToUserId: lead.assignedToUserId,
        isActive: lead.isActive }, metadata })}::jsonb, ${JSON.stringify(result)}::jsonb)`);
    return result;
  });
}

/**
 * Read-only: reports the queue state of every Lead Radar lead in the intake
 * tenant so invisible queue records can be explained. Runs once (ledger).
 * Logs IDs, flags, company names and audit action names; no contact values.
 */
const QUEUE_AUDIT_ID = "lead-radar-queue-visibility-audit-2026-12-04";
async function auditQueueVisibility() {
  const orgId = process.env.INBOUND_LEADS_ORG_ID;
  if (!orgId) return;
  if ((await db.execute(sql`select 1 from lead_radar_data_fixes where id = ${QUEUE_AUDIT_ID}`)).rows.length) return;
  const rows = await db.select().from(leads).where(sql`${leads.metadata}->'leadRadar'->>'external_id' IS NOT NULL`);
  const members = new Set((await db.execute(sql`select user_id from org_users where org_id = ${orgId}`)).rows.map((r) => String(r.user_id)));
  const summary: Record<string, number> = {};
  for (const lead of rows) {
    const metadata = (lead.metadata ?? {}) as Record<string, unknown>;
    const radar = (metadata.leadRadar ?? {}) as Record<string, unknown>;
    const queue = (metadata.leadQueue ?? null) as Record<string, unknown> | null;
    const linkedId = typeof radar.account_id === "string" ? radar.account_id : null;
    const [account] = linkedId ? await db.select({ orgId: accounts.orgId, isActive: accounts.isActive })
      .from(accounts).where(eq(accounts.id, linkedId)) : [];
    const history = await db.select({ action: auditEvents.action, at: auditEvents.createdAt })
      .from(auditEvents).where(and(eq(auditEvents.entityType, "lead"), eq(auditEvents.entityId, lead.id)))
      .orderBy(auditEvents.createdAt);
    const visibleInQueued = lead.orgId === orgId && lead.isActive && !!queue && lead.status === "queued" && !lead.assignedToUserId;
    const reason = lead.orgId !== orgId ? "other_tenant" : !lead.isActive ? "deleted" : !queue ? "no_queue_metadata"
      : lead.status === "dismissed" ? "dismissed" : lead.assignedToUserId ? "claimed" : lead.status !== "queued" ? `status_${lead.status}` : "visible";
    summary[reason] = (summary[reason] ?? 0) + 1;
    logger.info({
      event: "lead_radar_queue_audit", leadId: lead.id, externalId: radar.external_id, company: lead.company,
      tenantMatches: lead.orgId === orgId, status: lead.status, isActive: lead.isActive, reason, visibleInQueued,
      assigned: !!lead.assignedToUserId, assigneeIsMember: lead.assignedToUserId ? members.has(lead.assignedToUserId) : null,
      convertedOpportunity: !!lead.convertedOpportunityId, queueKeys: queue ? Object.keys(queue) : [],
      dismissReason: queue?.dismissReason ?? null, worked: queue?.worked ?? null, assignedAt: queue?.assignedAt ?? null,
      linkedAccount: linkedId ? { id: linkedId, exists: !!account, sameTenant: account?.orgId === orgId, isActive: account?.isActive ?? null } : null,
      createdAt: lead.createdAt, updatedAt: lead.updatedAt,
      history: history.map((h) => `${h.action}@${h.at.toISOString()}`),
    }, "Lead Radar queue audit");
  }
  logger.info({ event: "lead_radar_queue_audit_summary", total: rows.length, summary }, "Lead Radar queue audit summary");
  await db.execute(sql`insert into lead_radar_data_fixes (id, lead_id, prior_metadata, result)
    values (${QUEUE_AUDIT_ID}, ${"00000000-0000-0000-0000-000000000000"}, '{}'::jsonb, ${JSON.stringify({ total: rows.length, summary })}::jsonb)`);
}

export async function runLeadRadarDataFixes() {
  await db.execute(sql`create table if not exists lead_radar_data_fixes (
    id text primary key, lead_id uuid not null, prior_metadata jsonb not null,
    result jsonb not null, applied_at timestamptz not null default now())`);
  for (const fix of FIXES) {
    try {
      const result = await runFix(fix);
      // IDs, field names and counts only; no contact values.
      logger.info({ event: "lead_radar_data_fix", fix: fix.id, leadId: fix.leadId, result }, "Lead Radar data fix");
    } catch (err) {
      logger.error({ event: "lead_radar_data_fix_failed", fix: fix.id, error: (err as Error).name }, "Lead Radar data fix failed");
    }
  }
  try {
    logger.info({ event: "lead_radar_data_fix", fix: RESTORE.id, leadId: RESTORE.leadId, result: await restoreToQueue() }, "Lead Radar data fix");
  } catch (err) {
    logger.error({ event: "lead_radar_data_fix_failed", fix: RESTORE.id, error: (err as Error).message }, "Lead Radar data fix failed");
  }
  await auditQueueVisibility().catch((err) =>
    logger.error({ event: "lead_radar_queue_audit_failed", error: (err as Error).message }, "Lead Radar queue audit failed"));
}
