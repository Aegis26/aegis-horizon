import { createHash, timingSafeEqual } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db, accounts, auditEvents, leads, opportunities, inboundLeadLog, type Lead } from "@workspace/db";
import { appendAuditEvent } from "./audit";
import { syncRadarContactToAccount, type RadarContactFields, type RadarContactSyncReport } from "./radarContacts";
import { IngestInboundLeadBody } from "@workspace/api-zod";
import { z } from "zod";
import { logger } from "../lib/logger";

const httpUrl = z.string().max(2000).url().refine((s) => {
  const u = new URL(s);
  return ["https:", "http:"].includes(u.protocol) && !u.username && !u.password;
}, "Must be an HTTP or HTTPS URL without credentials");
const nonempty = (max: number) => z.string().trim().min(1).max(max);
export const inboundLeadInput = IngestInboundLeadBody.extend({
  external_id: nonempty(200),
  company_name: nonempty(300),
  source: nonempty(200),
  signal_summary: nonempty(4000),
  website: httpUrl.optional(),
  source_url: httpUrl.optional(),
  contact_source_url: httpUrl.optional(),
  score: z.number().int().min(1).max(10).optional(),
  lead_score: z.number().int().min(0).max(100).optional(),
  score_reasons: z.array(nonempty(500)).max(20).optional(),
  audit_url: httpUrl.optional(),
  employee_estimate: z.number().int().min(0).max(2147483647).optional(),
  detected_at: z.string().datetime({ offset: true }),
  talking_points: z.array(nonempty(1000)).max(30).default([]),
}).strict().refine((v) => v.lead_score !== undefined || v.score !== undefined, {
  path: ["lead_score"], message: "Send lead_score (0-100) or score (1-10)",
});

/** Every Radar score on one 0-100 scale: lead_score wins; legacy 1-10 score is x10. */
export function radarScore100(radar: { lead_score?: unknown; score?: unknown } | null | undefined, fallback = 0) {
  if (typeof radar?.lead_score === "number") return radar.lead_score;
  if (typeof radar?.score === "number") return radar.score * 10;
  return fallback;
}

/** The exact predicate the shared "Queued" view uses. */
export function isVisibleInQueue(lead: Pick<Lead, "isActive" | "status" | "assignedToUserId" | "metadata">) {
  return lead.isActive && lead.status === "queued" && !lead.assignedToUserId &&
    !!((lead.metadata ?? {}) as Record<string, unknown>).leadQueue;
}

export type IngestOutcome = "queued" | "already_queued" | "already_claimed" | "rejected";
export type IngestResult = {
  outcome: IngestOutcome; lead_id: string | null; reason: string | null;
  visible_in_queue: boolean; lead_status: string | null; score: number | null;
  /** Deprecated: kept for older Radar clients. */
  status: "created" | "updated";
};
function result(outcome: IngestOutcome, lead: Lead, created: boolean, reason: string | null = null): IngestResult {
  return {
    outcome, lead_id: lead.id, reason, visible_in_queue: isVisibleInQueue(lead),
    lead_status: lead.status, score: lead.score, status: created ? "created" : "updated",
  };
}

// The ingestion service consumes a principal, not an environment variable.
// A future hashed-key registry can replace only this resolver.
export type InboundPrincipal = { orgId: string; keyId: string };
export function resolveInboundPrincipal(key: string | undefined): InboundPrincipal | null {
  const expected = process.env.INBOUND_LEADS_API_KEY;
  if (!expected) return null;
  const digest = (s: string) => createHash("sha256").update(s).digest();
  const matches = timingSafeEqual(digest(key ?? ""), digest(expected));
  if (!key || !matches) return null;
  const orgId = process.env.INBOUND_LEADS_ORG_ID;
  if (!orgId || !z.string().uuid().safeParse(orgId).success) throw new Error("Intake not configured");
  // Stable identifier, never a credential or credential digest in logs.
  return { orgId, keyId: "lead-radar-env-v1" };
}

export function websiteDomain(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value.includes("://") ? value : `https://${value}`)
      .hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  } catch { return null; }
}

export async function ingestLead(
  principal: InboundPrincipal,
  input: z.infer<typeof inboundLeadInput>,
  logId: string,
) {
  const orgId = principal.orgId;
  return db.transaction(async (tx) => {
    // Serialize intake per tenant: protects idempotency AND account/contact
    // matching across concurrent API replicas, not just this Node process.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`inbound-leads:${orgId}`}, 0))`);
    const [existing] = await tx.select().from(leads).where(and(
      eq(leads.orgId, orgId),
      sql`${leads.metadata}->'leadRadar'->>'external_id' = ${input.external_id}`,
    )).for("update");
    if (existing) {
      const res = await resolveExistingLead(tx, orgId, existing, input);
      await tx.update(inboundLeadLog).set({ result: res.outcome, error: res.reason }).where(eq(inboundLeadLog.id, logId));
      return res;
    }
    const orgAccounts = await tx.select().from(accounts).where(and(
      eq(accounts.orgId, orgId), eq(accounts.isActive, true),
    )).orderBy(accounts.createdAt, accounts.id);
    const domain = websiteDomain(input.website);
    const account = domain ? orgAccounts.find((a) => websiteDomain(a.website) === domain) : undefined;
    const { firstName, lastName } = leadPersonName(input.contact_name, input.company_name);
    const note = `Created by Lead Radar from ${input.source}\n${input.signal_summary}`;
    const { talking_points, provenance } = separateProvenance(input.talking_points);
    const [lead] = await tx.insert(leads).values({
      orgId, firstName, lastName, company: input.company_name,
      email: input.contact_email, phone: input.contact_phone,
      industry: input.industry, companySize: input.employee_estimate, state: input.state,
      source: "Lead Radar", score: radarScore100(input),
      // Leads use new/working/qualified, not the opportunity pipeline stages.
      status: "queued", assignedToUserId: null, createdByUserId: null,
      metadata: {
        leadQueue: { queuedAt: new Date().toISOString(), existingAccountName: account?.name ?? null },
        leadRadar: { ...input, talking_points, ...(provenance.length ? { provenance } : {}), note },
      },
    }).returning();
    await tx.update(inboundLeadLog).set({ result: "queued" }).where(eq(inboundLeadLog.id, logId));
    return result("queued", lead, true, "created");
  });
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type InboundLeadInput = z.infer<typeof inboundLeadInput>;
const blank = (v: string | null | undefined) => !v || !v.trim();

/**
 * Leads require a first and last name. Without a verified person, keep the
 * company name whole in the first-name slot (never split it into a fake
 * person) and mark the last name as the business's general contact.
 */
export const GENERAL_LEAD_LAST_NAME = "(main office)";
export function leadPersonName(contactName: string | null | undefined, companyName: string) {
  const name = contactName?.trim();
  if (!name) return { firstName: companyName.trim(), lastName: GENERAL_LEAD_LAST_NAME };
  const [firstName, ...rest] = name.split(/\s+/);
  return { firstName, lastName: rest.join(" ") || "-" };
}
/** Older intake split the company name into first/last; both forms are placeholders. */
function isPlaceholderName(lead: Lead, companyName: string) {
  const [first, ...rest] = companyName.trim().split(/\s+/);
  return (lead.firstName === first && lead.lastName === rest.join(" ")) ||
    (lead.firstName === companyName.trim() && lead.lastName === GENERAL_LEAD_LAST_NAME);
}

const URL_RE = /https?:\/\/\S+/i;
const PROVENANCE_RE = /^\s*(sources?|verified|verification|contact (info|information|details?)|found (on|via|at)|retrieved from)\b/i;
/**
 * Talking points are sales copy. Source citations and verification notes are
 * provenance: kept, but stored and shown separately. Nothing is discarded.
 */
export function separateProvenance(points: string[]) {
  const talking_points: string[] = [];
  const provenance: string[] = [];
  for (const point of points) {
    const withoutUrls = point.replace(new RegExp(URL_RE.source, "gi"), "").replace(/[\s()[\]:;,.-]+/g, " ").trim();
    if (PROVENANCE_RE.test(point) || (URL_RE.test(point) && withoutUrls.split(" ").length <= 4)) provenance.push(point);
    else talking_points.push(point);
  }
  return { talking_points, provenance };
}

/**
 * Decides what a re-sent external_id means for the shared queue.
 * - Converted, or claimed/assigned and still active: enrich only -> already_claimed.
 * - Active, unclaimed and already queued: enrich only -> already_queued.
 * - Active, unclaimed, not dismissed but missing from the queue (legacy rows,
 *   stray statuses): put into the queue -> queued.
 * - Deleted or dismissed in Horizon: a person removed it, so it returns to the
 *   queue only when Radar re-qualifies it with a detected_at newer than that
 *   removal -> queued; otherwise -> rejected with the reason.
 * Re-queueing keeps the lead ID, names, contact details and user edits; it
 * clears the claim and drops a link to an Account that is no longer active.
 * Intake never creates Accounts or contacts.
 */
async function resolveExistingLead(tx: Tx, orgId: string, existing: Lead, input: InboundLeadInput): Promise<IngestResult> {
  const queue = ((existing.metadata ?? {}) as Record<string, unknown>).leadQueue as Record<string, unknown> | undefined;
  if (existing.convertedOpportunityId) {
    const lead = await enrichExistingLead(tx, orgId, existing, input);
    return result("already_claimed", lead, false, "converted_to_opportunity");
  }
  if (existing.isActive && existing.assignedToUserId) {
    const lead = await enrichExistingLead(tx, orgId, existing, input);
    return result("already_claimed", lead, false, "claimed_or_assigned");
  }
  if (existing.isActive && isVisibleInQueue(existing)) {
    const lead = await enrichExistingLead(tx, orgId, existing, input);
    return result("already_queued", lead, false);
  }
  const removed = !existing.isActive ? "deleted" : existing.status === "dismissed" ? "dismissed" : null;
  if (removed) {
    const [event] = await tx.select({ at: auditEvents.createdAt }).from(auditEvents).where(and(
      eq(auditEvents.orgId, orgId), eq(auditEvents.entityType, "lead"), eq(auditEvents.entityId, existing.id),
      inArray(auditEvents.action, removed === "deleted" ? ["lead.deleted"] : ["lead.queue.dismiss"]),
    )).orderBy(desc(auditEvents.createdAt)).limit(1);
    const removedAt = event?.at ?? existing.updatedAt;
    if (!(new Date(input.detected_at) > removedAt)) {
      // Nothing is written: the person's decision stands until a newer signal.
      return result("rejected", existing, false,
        `${removed}_in_horizon: removed ${removedAt.toISOString()}; send a newer detected_at to re-qualify`);
    }
  }
  const lead = await requeueLead(tx, orgId, existing, input);
  return result("queued", lead, false, removed ? `requalified_after_${removed}` : "added_to_queue");
}

async function requeueLead(tx: Tx, orgId: string, existing: Lead, input: InboundLeadInput) {
  const enriched = await enrichExistingLead(tx, orgId, existing, input);
  const metadata = (enriched.metadata ?? {}) as Record<string, unknown>;
  const radar = (metadata.leadRadar ?? {}) as Record<string, unknown>;
  const queue = (metadata.leadQueue ?? {}) as Record<string, unknown>;
  const linkedId = typeof radar.account_id === "string" ? radar.account_id : null;
  const [account] = linkedId ? await tx.select({ isActive: accounts.isActive }).from(accounts)
    .where(and(eq(accounts.orgId, orgId), eq(accounts.id, linkedId))) : [];
  const { account_id: _a, contact_id: _c, ...unlinked } = radar;
  const { assignedAt: _t, dismissReason: _d, ...restQueue } = queue;
  const [updated] = await tx.update(leads).set({
    status: "queued", assignedToUserId: null, isActive: true,
    metadata: { ...metadata, leadRadar: linkedId && !account?.isActive ? unlinked : radar,
      leadQueue: { ...restQueue, queuedAt: new Date().toISOString(), worked: false } },
  }).where(and(eq(leads.orgId, orgId), eq(leads.id, existing.id))).returning();
  await appendAuditEvent({
    orgId, actorUserId: null, entityType: "lead", entityId: existing.id, action: "lead.queue.requeue",
    metadata: { assigneeId: null, reason: "Lead Radar re-qualified" },
  }, tx);
  return updated;
}

/**
 * A re-sent Lead Radar payload only fills gaps. Values already present on the
 * lead, account or contact (including anything a user typed) are never replaced.
 * Caller holds the per-org intake advisory lock and the lead row lock.
 */
async function enrichExistingLead(tx: Tx, orgId: string, existing: Lead, input: InboundLeadInput): Promise<Lead> {
  const metadata = (existing.metadata ?? {}) as Record<string, unknown>;
  const radar = (metadata.leadRadar ?? {}) as Record<string, unknown> & { account_id?: string; provenance?: string[] };
  const radarFills: Record<string, unknown> = {};
  for (const key of ["contact_name", "contact_email", "contact_phone", "website", "city", "state", "contact_source_url"] as const) {
    const value = input[key];
    if (value && blank(radar[key] as string | undefined)) radarFills[key] = value;
  }
  const leadFills: Partial<typeof leads.$inferInsert> = {};
  // Replace the name only while it is still the untouched company placeholder.
  if (input.contact_name?.trim() && blank(radar.contact_name as string | undefined) &&
    isPlaceholderName(existing, String(radar.company_name ?? existing.company ?? ""))) {
    Object.assign(leadFills, leadPersonName(input.contact_name, ""));
  }
  if (input.contact_email && blank(existing.email)) leadFills.email = input.contact_email;
  if (input.contact_phone && blank(existing.phone)) leadFills.phone = input.contact_phone;
  if (input.state && blank(existing.state)) leadFills.state = input.state;
  const { talking_points, provenance } = separateProvenance(input.talking_points);
  const mergedProvenance = [...new Set([...(radar.provenance ?? []), ...provenance])];

  // Transaction-local flag read by the lead_queue_worked trigger.
  await tx.execute(sql`select set_config('aegis.lead_radar_enrichment', 'on', true)`);
  const updatedRadar = {
    ...radar, ...radarFills, score: input.score, lead_score: input.lead_score,
    score_reasons: input.score_reasons ?? radar.score_reasons, audit_url: input.audit_url ?? radar.audit_url,
    signal_summary: input.signal_summary, detected_at: input.detected_at,
    talking_points, ...(mergedProvenance.length ? { provenance: mergedProvenance } : {}),
  };
  const [updated] = await tx.update(leads).set({
    ...leadFills, score: radarScore100(input), metadata: { ...metadata, leadRadar: updatedRadar },
  }).where(and(eq(leads.id, existing.id), eq(leads.orgId, orgId))).returning();
  // The incoming payload's structured fields describe who Radar verified now.
  const sync = await syncLeadToLinkedAccount(tx, orgId, updated, {
    contact_name: input.contact_name ?? null, contact_email: input.contact_email ?? null,
    contact_phone: input.contact_phone ?? null, website: input.website ?? null,
    city: input.city ?? null, state: input.state ?? null,
  });
  // IDs and field names only; never contact values.
  logger.info({
    event: "lead_radar_contact_sync", leadId: existing.id, accountId: sync?.accountId ?? null,
    contactId: sync?.contactId ?? null, contactCreated: sync?.contactCreated ?? false,
    contactKind: sync?.contactKind ?? null, filled: sync?.filled ?? [], preserved: sync?.preserved ?? [],
    structuredFields: (["contact_name", "contact_email", "contact_phone", "website", "city", "state", "contact_source_url"] as const)
      .filter((k) => input[k]),
    talkingPointsWithUrls: input.talking_points.filter((t) => URL_RE.test(t)).length,
  }, "Lead Radar contact sync");
  return updated;
}

/**
 * The Account a working lead is attached to: the stored queue link, then the
 * converted opportunity's Account, then (for claimed/assigned leads only) the
 * same-org Account matching its website domain or exact company name.
 */
export async function linkedAccountId(tx: Tx, orgId: string, lead: Lead) {
  const radar = ((lead.metadata ?? {}) as { leadRadar?: { account_id?: string; website?: string; company_name?: string } }).leadRadar;
  if (radar?.account_id) return radar.account_id;
  if (lead.convertedOpportunityId) {
    const [opp] = await tx.select({ accountId: opportunities.accountId }).from(opportunities)
      .where(and(eq(opportunities.orgId, orgId), eq(opportunities.id, lead.convertedOpportunityId)));
    if (opp?.accountId) return opp.accountId;
  }
  if (["queued", "dismissed"].includes(lead.status) || !lead.assignedToUserId) return null;
  const orgAccounts = await tx.select({ id: accounts.id, name: accounts.name, website: accounts.website }).from(accounts)
    .where(and(eq(accounts.orgId, orgId), eq(accounts.isActive, true))).orderBy(accounts.createdAt, accounts.id);
  const domain = websiteDomain(radar?.website);
  const company = (radar?.company_name ?? lead.company ?? "").trim();
  return (domain ? orgAccounts.find((a) => websiteDomain(a.website) === domain) : undefined)?.id
    ?? (company ? orgAccounts.find((a) => a.name.trim() === company)?.id : undefined)
    ?? null;
}

/** Applies the lead's stored structured Radar contact fields to its linked Account. */
export async function syncLeadToLinkedAccount(
  tx: Tx, orgId: string, lead: Lead, fields?: RadarContactFields,
): Promise<RadarContactSyncReport | null> {
  const radar = ((lead.metadata ?? {}) as { leadRadar?: Record<string, unknown> }).leadRadar;
  if (!radar) return null;
  const accountId = await linkedAccountId(tx, orgId, lead);
  if (!accountId) return null;
  const str = (k: string) => (typeof radar[k] === "string" ? (radar[k] as string) : null);
  return syncRadarContactToAccount(tx, orgId, accountId, fields ?? {
    contact_name: str("contact_name"),
    contact_email: str("contact_email"),
    contact_phone: str("contact_phone"),
    website: str("website"), city: str("city"), state: str("state"),
  }, {
    external_id: String(radar.external_id ?? ""), radar_source: str("source") ?? "Lead Radar",
    source_url: str("source_url"), contact_source_url: str("contact_source_url"),
  });
}
