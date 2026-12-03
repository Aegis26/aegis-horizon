import { and, eq, sql } from "drizzle-orm";
import { db, leads, type Lead } from "@workspace/db";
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
}
