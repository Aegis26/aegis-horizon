import type { Request } from "express";
import { and, eq, inArray } from "drizzle-orm";
import { db, leads, orgUsers, users, type Lead } from "@workspace/db";
import { appendAuditEvent, auditContext } from "./audit";
import { GENERAL_LEAD_LAST_NAME, radarScore100 } from "./inboundLeads";
import { effectiveMemberDisplayName } from "../lib/memberDisplayName";

export const LEAD_EXPORT_COLUMNS = [
  "Company name", "Contact name", "Contact email", "Contact phone", "Website", "City", "State",
  "Lead type", "Score", "Source", "Signal summary", "Suggested offer", "Talking points",
  "Assigned to", "Status", "Created date",
] as const;

type Radar = {
  company_name?: string; contact_name?: string; contact_email?: string; contact_phone?: string;
  website?: string; city?: string; state?: string; lead_type?: string; source?: string;
  signal_summary?: string; suggested_offer?: string; talking_points?: string[];
  lead_score?: number; score?: number;
};
export const leadRadar = (lead: Lead) => (lead.metadata as { leadRadar?: Radar } | null)?.leadRadar;

/** Score shown in the app: Radar leads on the 0-100 scale, other leads their stored score. */
export const exportScore = (lead: Lead) => {
  const radar = leadRadar(lead);
  return radar ? radarScore100(radar, lead.score) : lead.score;
};

const PHONE_LIKE = /^\+?[\d\s().-]+$/;
/**
 * RFC 4180 quoting plus spreadsheet formula-injection protection: a cell that
 * would start a formula is prefixed with an apostrophe. Phone numbers such as
 * "+15125550100" are left intact.
 */
export function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? "" : String(value);
  if (/^[=@\t\r]/.test(s) || (/^[+-]/.test(s) && !PHONE_LIKE.test(s))) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function leadsToCsv(rows: Lead[], memberNames: Map<string, string>): string {
  const lines = [LEAD_EXPORT_COLUMNS.map(csvCell).join(",")];
  for (const lead of rows) {
    const r = leadRadar(lead) ?? {};
    const personName = lead.lastName === GENERAL_LEAD_LAST_NAME ? "" : `${lead.firstName} ${lead.lastName}`.trim();
    lines.push([
      lead.company ?? r.company_name,
      r.contact_name ?? personName,
      lead.email ?? r.contact_email,
      lead.phone ?? r.contact_phone,
      r.website, r.city, lead.state ?? r.state, r.lead_type,
      exportScore(lead),
      r.source ? `${lead.source ?? "Lead Radar"} (${r.source})` : lead.source,
      r.signal_summary, r.suggested_offer,
      (r.talking_points ?? []).join(" | "),
      lead.assignedToUserId ? memberNames.get(lead.assignedToUserId) ?? "Former member" : "",
      lead.status,
      lead.createdAt.toISOString().slice(0, 10),
    ].map(csvCell).join(","));
  }
  // BOM so Excel opens UTF-8 correctly.
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

export async function memberNamesFor(orgId: string) {
  const members = await db.select({ id: users.id, displayName: orgUsers.displayName, fullName: users.fullName, email: users.email })
    .from(orgUsers).innerJoin(users, eq(users.id, orgUsers.userId)).where(eq(orgUsers.orgId, orgId));
  return new Map(members.map((m) => [m.id, effectiveMemberDisplayName(m, m)]));
}

/** Loads full rows for already-authorized lead IDs, keeping the caller's order. */
export async function leadsByIds(orgId: string, ids: string[]) {
  if (!ids.length) return [];
  const rows = await db.select().from(leads).where(and(eq(leads.orgId, orgId), inArray(leads.id, ids)));
  const byId = new Map(rows.map((l) => [l.id, l]));
  return ids.map((id) => byId.get(id)).filter((l): l is Lead => !!l);
}

/** Records the export (who, which view, filters, row count; never lead contents) and sends the file. */
export async function sendLeadExport(
  req: Request, res: import("express").Response, view: "leads" | "lead_queue",
  filters: Record<string, unknown>, rows: Lead[],
) {
  const orgId = req.currentOrg!.id;
  const csv = leadsToCsv(rows, await memberNamesFor(orgId));
  await appendAuditEvent({
    orgId, action: "lead.export", entityType: "lead", entityId: null, ...auditContext(req),
    metadata: { view, filters, rowCount: rows.length },
  });
  const date = new Date().toISOString().slice(0, 10);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${view === "leads" ? "leads" : "lead-queue"}-${date}.csv"`);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Export-Row-Count", String(rows.length));
  res.send(csv);
}
