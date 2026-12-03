import { and, eq } from "drizzle-orm";
import { db, accounts, activities, contacts } from "@workspace/db";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Label for a business line/inbox when Radar has no verified person. */
export const GENERAL_CONTACT = { firstName: "Main", lastName: "Office", title: "General business contact" } as const;
export const GENERAL_CONTACT_KIND = "general_office";

export type RadarContactFields = {
  contact_name?: string | null;
  contact_email?: string | null;
  contact_phone?: string | null;
  website?: string | null;
  city?: string | null;
  state?: string | null;
};
export type RadarProvenance = {
  external_id: string;
  radar_source: string;
  source_url?: string | null;
  contact_source_url?: string | null;
};
export type RadarContactSyncReport = {
  accountId: string;
  contactId: string | null;
  contactCreated: boolean;
  contactKind: "person" | "general_office" | null;
  filled: string[];
  preserved: string[];
};

const blank = (v: string | null | undefined) => !v || !v.trim();
const digits = (v: string | null | undefined) => (v ?? "").replace(/\D/g, "");
const clean = (v: string | null | undefined) => (v ?? "").trim() || null;

export function splitPersonName(name: string) {
  const [firstName, ...rest] = name.trim().split(/\s+/);
  return { firstName, lastName: rest.join(" ") || "-" };
}

const isGeneral = (c: typeof contacts.$inferSelect) =>
  (c.metadata as { contactKind?: string } | null)?.contactKind === GENERAL_CONTACT_KIND;

/**
 * Applies Radar's structured contact fields to one Account. Only empty values
 * are filled; anything already present (including user edits) is preserved.
 * Contacts are de-duplicated within the Account by email, phone digits, exact
 * name, then (for name-less details) the Account's existing general contact.
 * Caller must hold the per-org intake lock inside a transaction.
 */
export async function syncRadarContactToAccount(
  tx: Tx, orgId: string, accountId: string, fields: RadarContactFields, provenance: RadarProvenance,
): Promise<RadarContactSyncReport | null> {
  const [account] = await tx.select().from(accounts).where(and(
    eq(accounts.orgId, orgId), eq(accounts.id, accountId), eq(accounts.isActive, true),
  )).for("update");
  if (!account) return null;
  const report: RadarContactSyncReport = {
    accountId: account.id, contactId: null, contactCreated: false, contactKind: null, filled: [], preserved: [],
  };
  const name = clean(fields.contact_name);
  const email = clean(fields.contact_email);
  const phone = clean(fields.contact_phone);
  const lines: string[] = [];
  const enrichment = {
    external_id: provenance.external_id, radar_source: provenance.radar_source,
    source_url: provenance.source_url ?? null, contact_source_url: provenance.contact_source_url ?? null,
    received_at: new Date().toISOString(),
  };

  // Account-level company details.
  const accountFills: Partial<typeof accounts.$inferInsert> = {};
  const accountField = (key: "website" | "city" | "state" | "phone", value: string | null, label: string) => {
    if (!value) return;
    if (blank(account[key])) { accountFills[key] = value; report.filled.push(`account.${key}`); lines.push(`${label}: ${value}`); }
    else if (account[key]!.trim() !== value) report.preserved.push(`account.${key}`);
  };
  accountField("website", clean(fields.website), "Website");
  accountField("city", clean(fields.city), "City");
  accountField("state", clean(fields.state), "State");
  // Without a person, the phone is the company's main line.
  if (!name) accountField("phone", phone, "Main phone");
  if (Object.keys(accountFills).length) {
    await tx.update(accounts).set(accountFills).where(and(eq(accounts.orgId, orgId), eq(accounts.id, account.id)));
  }

  if (name || email || phone) {
    const rows = await tx.select().from(contacts).where(and(
      eq(contacts.orgId, orgId), eq(contacts.accountId, account.id), eq(contacts.isActive, true),
    )).orderBy(contacts.createdAt, contacts.id).for("update");
    const person = name ? splitPersonName(name) : null;
    const matched =
      (email && rows.find((c) => c.email?.trim().toLowerCase() === email.toLowerCase())) ||
      (phone && digits(phone).length >= 7 && rows.find((c) => digits(c.phone) === digits(phone))) ||
      (person && rows.find((c) => c.firstName.trim() === person.firstName && c.lastName.trim() === person.lastName)) ||
      (!person && rows.find(isGeneral)) ||
      undefined;
    if (matched) {
      report.contactId = matched.id;
      report.contactKind = isGeneral(matched) ? "general_office" : "person";
      const fills: Partial<typeof contacts.$inferInsert> = {};
      for (const [key, value] of [["email", email], ["phone", phone]] as const) {
        if (!value) continue;
        if (blank(matched[key])) { fills[key] = value; report.filled.push(`contact.${key}`); }
        else if (key === "email" ? matched.email!.trim().toLowerCase() !== value.toLowerCase() : digits(matched.phone) !== digits(value)) {
          report.preserved.push(`contact.${key}`);
        }
      }
      if (Object.keys(fills).length) {
        await tx.update(contacts).set({
          ...fills,
          metadata: { ...((matched.metadata ?? {}) as Record<string, unknown>), leadRadarEnrichment: enrichment },
        }).where(and(eq(contacts.orgId, orgId), eq(contacts.id, matched.id)));
        const who = `${matched.firstName} ${matched.lastName}`.trim();
        if (fills.email) lines.push(`${who} email: ${fills.email}`);
        if (fills.phone) lines.push(`${who} phone: ${fills.phone}`);
      }
    } else {
      const general = !person;
      const [contact] = await tx.insert(contacts).values({
        orgId, accountId: account.id,
        ...(general ? GENERAL_CONTACT : person),
        email, phone,
        ownerUserId: account.ownerUserId, createdByUserId: null,
        metadata: {
          source: "Lead Radar",
          ...(general ? { contactKind: GENERAL_CONTACT_KIND } : {}),
          leadRadarEnrichment: enrichment,
        },
      }).returning();
      report.contactId = contact.id;
      report.contactCreated = true;
      report.contactKind = general ? "general_office" : "person";
      if (email) report.filled.push("contact.email");
      if (phone) report.filled.push("contact.phone");
      lines.push(`New ${general ? "general business contact" : "contact"}: ${[
        `${contact.firstName} ${contact.lastName}`.trim(), email, phone,
      ].filter(Boolean).join(", ")}`);
    }
  }

  if (lines.length) {
    const src = provenance.contact_source_url ?? provenance.source_url;
    await tx.insert(activities).values({
      orgId, accountId: account.id, contactId: report.contactId, type: "note",
      subject: "Contact info added by Lead Radar",
      body: `Contact info added by Lead Radar\n${lines.join("\n")}\nSource: ${provenance.radar_source}${src ? ` (${src})` : ""}`,
      createdByUserId: null,
      metadata: { source: "lead_radar", external_id: provenance.external_id },
    });
  }
  return report;
}
