import { createHash, timingSafeEqual } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db, accounts, activities, contacts, leads, opportunities, inboundLeadLog, type Lead } from "@workspace/db";
import { IngestInboundLeadBody } from "@workspace/api-zod";
import { z } from "zod";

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
  score: z.number().int().min(1).max(10),
  employee_estimate: z.number().int().min(0).max(2147483647).optional(),
  detected_at: z.string().datetime({ offset: true }),
  talking_points: z.array(nonempty(1000)).max(30).default([]),
}).strict();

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
      await enrichExistingLead(tx, orgId, existing, input);
      await tx.update(inboundLeadLog).set({ result: "updated" }).where(eq(inboundLeadLog.id, logId));
      return { status: "updated" as const, lead_id: existing.id };
    }
    const orgAccounts = await tx.select().from(accounts).where(and(
      eq(accounts.orgId, orgId), eq(accounts.isActive, true),
    )).orderBy(accounts.createdAt, accounts.id);
    const domain = websiteDomain(input.website);
    const account = domain ? orgAccounts.find((a) => websiteDomain(a.website) === domain) : undefined;
    const [firstName, ...rest] = (input.contact_name?.trim() || input.company_name).split(/\s+/);
    const lastName = rest.join(" ");
    const note = `Created by Lead Radar from ${input.source}\n${input.signal_summary}`;
    const [lead] = await tx.insert(leads).values({
      orgId, firstName, lastName, company: input.company_name,
      email: input.contact_email, phone: input.contact_phone,
      industry: input.industry, companySize: input.employee_estimate, state: input.state,
      source: "Lead Radar", score: input.score,
      // Leads use new/working/qualified, not the opportunity pipeline stages.
      status: "queued", assignedToUserId: null, createdByUserId: null,
      metadata: {
        leadQueue: { queuedAt: new Date().toISOString(), existingAccountName: account?.name ?? null },
        leadRadar: { ...input, note },
      },
    }).returning();
    await tx.update(inboundLeadLog).set({ result: "created" }).where(eq(inboundLeadLog.id, logId));
    return { status: "created" as const, lead_id: lead.id };
  });
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type InboundLeadInput = z.infer<typeof inboundLeadInput>;
const blank = (v: string | null | undefined) => !v || !v.trim();
const digits = (v: string | null | undefined) => (v ?? "").replace(/\D/g, "");
export function splitContactName(name: string) {
  const [firstName, ...rest] = name.trim().split(/\s+/);
  return { firstName, lastName: rest.join(" ") };
}

/**
 * A re-sent Lead Radar payload only fills gaps. Values already present on the
 * lead, account or contact (including anything a user typed) are never replaced.
 * Caller holds the per-org intake advisory lock and the lead row lock.
 */
async function enrichExistingLead(tx: Tx, orgId: string, existing: Lead, input: InboundLeadInput) {
  const metadata = (existing.metadata ?? {}) as Record<string, unknown>;
  const radar = (metadata.leadRadar ?? {}) as Record<string, unknown> & { account_id?: string };
  const radarFills: Record<string, unknown> = {};
  for (const key of ["contact_name", "contact_email", "contact_phone", "website", "city", "state"] as const) {
    const value = input[key];
    if (value && blank(radar[key] as string | undefined)) radarFills[key] = value;
  }
  const leadFills: Partial<typeof leads.$inferInsert> = {};
  // Without a contact name, intake used the company name as a placeholder.
  // Replace it only while it is still that untouched placeholder.
  if (input.contact_name?.trim() && blank(radar.contact_name as string | undefined)) {
    const placeholder = splitContactName(String(radar.company_name ?? existing.company ?? ""));
    if (existing.firstName === placeholder.firstName && existing.lastName === placeholder.lastName) {
      Object.assign(leadFills, splitContactName(input.contact_name));
    }
  }
  if (input.contact_email && blank(existing.email)) leadFills.email = input.contact_email;
  if (input.contact_phone && blank(existing.phone)) leadFills.phone = input.contact_phone;
  if (input.state && blank(existing.state)) leadFills.state = input.state;

  // Transaction-local flag read by the lead_queue_worked trigger.
  await tx.execute(sql`select set_config('aegis.lead_radar_enrichment', 'on', true)`);
  await tx.update(leads).set({
    ...leadFills,
    score: input.score,
    metadata: { ...metadata, leadRadar: {
      ...radar, ...radarFills, score: input.score, signal_summary: input.signal_summary,
      talking_points: input.talking_points,
    } },
  }).where(and(eq(leads.id, existing.id), eq(leads.orgId, orgId)));

  const accountId = await linkedAccountId(tx, orgId, existing, radar.account_id);
  if (accountId) await enrichLinkedAccount(tx, orgId, accountId, input);
}

async function linkedAccountId(tx: Tx, orgId: string, lead: Lead, radarAccountId: string | undefined) {
  let accountId = radarAccountId ?? null;
  if (!accountId && lead.convertedOpportunityId) {
    const [opp] = await tx.select({ accountId: opportunities.accountId }).from(opportunities)
      .where(and(eq(opportunities.orgId, orgId), eq(opportunities.id, lead.convertedOpportunityId)));
    accountId = opp?.accountId ?? null;
  }
  return accountId;
}

async function enrichLinkedAccount(tx: Tx, orgId: string, accountId: string, input: InboundLeadInput) {
  const [account] = await tx.select().from(accounts).where(and(
    eq(accounts.orgId, orgId), eq(accounts.id, accountId), eq(accounts.isActive, true),
  )).for("update");
  if (!account) return;
  const name = input.contact_name?.trim();
  const email = input.contact_email?.trim();
  const phone = input.contact_phone?.trim();
  const changes: string[] = [];
  let contactId: string | null = null;
  const provenance = {
    source: "Lead Radar",
    leadRadarEnrichment: {
      external_id: input.external_id, radar_source: input.source,
      source_url: input.source_url ?? null, received_at: new Date().toISOString(),
    },
  };

  if (!name && !email) {
    // A phone with no person is the company's line, not a nameless Contact.
    if (phone && blank(account.phone)) {
      await tx.update(accounts).set({ phone }).where(and(eq(accounts.orgId, orgId), eq(accounts.id, account.id)));
      changes.push(`Main phone: ${phone}`);
    }
  } else {
    const rows = await tx.select().from(contacts).where(and(
      eq(contacts.orgId, orgId), eq(contacts.accountId, account.id), eq(contacts.isActive, true),
    )).orderBy(contacts.createdAt, contacts.id).for("update");
    const parsedName = name ? splitContactName(name) : null;
    const matched =
      (email && rows.find((c) => c.email?.trim().toLowerCase() === email.toLowerCase())) ||
      (phone && digits(phone).length >= 7 && rows.find((c) => digits(c.phone) === digits(phone))) ||
      (parsedName && rows.find((c) => c.firstName.trim() === parsedName.firstName && c.lastName.trim() === parsedName.lastName)) ||
      undefined;
    if (matched) {
      const fills: Partial<typeof contacts.$inferInsert> = {};
      if (email && blank(matched.email)) fills.email = email;
      if (phone && blank(matched.phone)) fills.phone = phone;
      if (Object.keys(fills).length) {
        const existingMeta = (matched.metadata ?? {}) as Record<string, unknown>;
        await tx.update(contacts).set({
          ...fills,
          metadata: { ...existingMeta, leadRadarEnrichment: provenance.leadRadarEnrichment },
        }).where(and(eq(contacts.orgId, orgId), eq(contacts.id, matched.id)));
        contactId = matched.id;
        const who = `${matched.firstName} ${matched.lastName}`.trim();
        if (fills.email) changes.push(`${who} email: ${fills.email}`);
        if (fills.phone) changes.push(`${who} phone: ${fills.phone}`);
      }
    } else {
      const contactName = parsedName ?? splitContactName(email!.split("@")[0]);
      const [contact] = await tx.insert(contacts).values({
        orgId, accountId: account.id, ...contactName,
        email: email || null, phone: phone || null,
        ownerUserId: account.ownerUserId, createdByUserId: null,
        metadata: provenance,
      }).returning();
      contactId = contact.id;
      changes.push(`New contact: ${[`${contact.firstName} ${contact.lastName}`.trim(), email, phone].filter(Boolean).join(", ")}`);
    }
  }

  if (!changes.length) return;
  await tx.insert(activities).values({
    orgId, accountId: account.id, contactId, type: "note",
    subject: "Contact info added by Lead Radar",
    body: `Contact info added by Lead Radar\n${changes.join("\n")}\nSource: ${input.source}${input.source_url ? ` (${input.source_url})` : ""}`,
    createdByUserId: null,
    metadata: { source: "lead_radar", external_id: input.external_id },
  });
}
