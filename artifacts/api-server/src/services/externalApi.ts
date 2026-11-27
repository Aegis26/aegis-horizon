import { and, asc, eq, sql } from "drizzle-orm";
import { accounts, activities, contacts, db } from "@workspace/db";
import {
  contactName, formatDuration, phoneMatchDigits,
  type CallActivityInput, type ContactAddress, type ContactUpsertInput,
} from "../lib/externalApiInput";
import { appendAuditEvent } from "./audit";

export const NEXIS_SOURCE = "Aegis Nexis";
const ACTIVITY_EXTERNAL_PREFIX = "aegis-nexis:call:";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Contact = typeof contacts.$inferSelect;
type ContactMeta = {
  source?: string;
  tags?: string[];
  address?: ContactAddress;
  company?: string;
  [key: string]: unknown;
};

export class ExternalApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

function lock(tx: Tx, name: string) {
  return tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${name}, 0))`);
}

async function findContact(
  tx: Tx, orgId: string, phone: string | undefined, email: string | undefined,
): Promise<{ contact: Contact; matchedBy: "phone" | "email" } | null> {
  if (phone) {
    const digits = phoneMatchDigits(phone);
    const [byPhone] = await tx.select().from(contacts).where(and(
      eq(contacts.orgId, orgId), eq(contacts.isActive, true),
      sql`regexp_replace(coalesce(${contacts.phone}, ''), '\\D', '', 'g') in (${sql.join(digits.map((d) => sql`${d}`), sql`, `)})`,
    )).orderBy(asc(contacts.createdAt), asc(contacts.id)).limit(1);
    if (byPhone) return { contact: byPhone, matchedBy: "phone" };
  }
  if (email) {
    const [byEmail] = await tx.select().from(contacts).where(and(
      eq(contacts.orgId, orgId), eq(contacts.isActive, true),
      sql`lower(${contacts.email}) = ${email.toLowerCase()}`,
    )).orderBy(asc(contacts.createdAt), asc(contacts.id)).limit(1);
    if (byEmail) return { contact: byEmail, matchedBy: "email" };
  }
  return null;
}

export function contactOut(contact: Contact, accountName: string | null) {
  const meta = (contact.metadata ?? {}) as ContactMeta;
  return {
    id: contact.id,
    account_id: contact.accountId,
    first_name: contact.firstName,
    last_name: contact.lastName,
    email: contact.email,
    phone: contact.phone,
    title: contact.title,
    company: meta.company ?? accountName,
    address: meta.address ?? null,
    tags: meta.tags ?? [],
    source: meta.source ?? null,
    created_at: contact.createdAt.toISOString(),
    updated_at: contact.updatedAt.toISOString(),
  };
}

async function accountForNewContact(
  tx: Tx, orgId: string, input: ContactUpsertInput, displayName: string,
): Promise<{ id: string; name: string }> {
  if (input.company) {
    const [existing] = await tx.select({ id: accounts.id, name: accounts.name }).from(accounts).where(and(
      eq(accounts.orgId, orgId), eq(accounts.isActive, true),
      sql`lower(${accounts.name}) = ${input.company.toLowerCase()}`,
    )).orderBy(asc(accounts.createdAt), asc(accounts.id)).limit(1);
    if (existing) return existing;
  }
  // Callers without a company become an individual account so the contact,
  // its calls, and follow-up work still have a home in the CRM.
  const [account] = await tx.insert(accounts).values({
    orgId,
    name: input.company ?? displayName,
    phone: input.company ? null : input.phone ?? null,
    address: input.address?.street ?? null,
    city: input.address?.city ?? null,
    state: input.address?.state ?? null,
    zip: input.address?.postal_code ?? null,
    country: input.address?.country ?? null,
    ownerUserId: null,
    createdByUserId: null,
    metadata: { source: NEXIS_SOURCE },
  }).returning({ id: accounts.id, name: accounts.name });
  return account;
}

export async function upsertContact(orgId: string, tokenId: string, input: ContactUpsertInput) {
  const result = await db.transaction(async (tx) => {
    // Serializes matching per organization so concurrent first calls from the
    // same number cannot create two contacts.
    await lock(tx, `api-contacts:${orgId}`);
    const match = await findContact(tx, orgId, input.phone, input.email);
    const name = contactName(input);

    if (match) {
      const existing = match.contact;
      const meta = (existing.metadata ?? {}) as ContactMeta;
      const tags = input.tags ? [...new Set([...(meta.tags ?? []), ...input.tags])] : meta.tags;
      const [contact] = await tx.update(contacts).set({
        ...(name ? name : {}),
        ...(input.phone ? { phone: input.phone } : {}),
        ...(input.email ? { email: input.email } : {}),
        ...(input.title ? { title: input.title } : {}),
        metadata: {
          ...meta,
          source: meta.source ?? NEXIS_SOURCE,
          ...(tags ? { tags } : {}),
          ...(input.address ? { address: input.address } : {}),
          ...(input.company ? { company: input.company } : {}),
          aegisNexis: { lastSyncedAt: new Date().toISOString() },
        },
        updatedAt: new Date(),
      }).where(and(eq(contacts.id, existing.id), eq(contacts.orgId, orgId))).returning();
      const [account] = await tx.select({ name: accounts.name }).from(accounts)
        .where(and(eq(accounts.id, contact.accountId), eq(accounts.orgId, orgId)));
      return { status: "updated" as const, matchedBy: match.matchedBy, contact, accountName: account?.name ?? null };
    }

    const { firstName, lastName } = name ?? { firstName: "Unknown", lastName: "Caller" };
    const displayName = `${firstName} ${lastName}`.trim() || input.phone || input.email!;
    const account = await accountForNewContact(tx, orgId, input, displayName);
    const [contact] = await tx.insert(contacts).values({
      orgId,
      accountId: account.id,
      firstName,
      lastName,
      phone: input.phone ?? null,
      email: input.email ?? null,
      title: input.title ?? null,
      ownerUserId: null,
      createdByUserId: null,
      metadata: {
        source: NEXIS_SOURCE,
        tags: input.tags ? [...new Set(input.tags)] : [],
        ...(input.address ? { address: input.address } : {}),
        ...(input.company ? { company: input.company } : {}),
        aegisNexis: { lastSyncedAt: new Date().toISOString() },
      },
    }).returning();
    return { status: "created" as const, matchedBy: null, contact, accountName: account.name };
  });
  await appendAuditEvent({
    orgId, actorApiTokenId: tokenId,
    action: result.status === "created" ? "contact.created" : "contact.updated",
    entityType: "contact", entityId: result.contact.id,
    metadata: { source: NEXIS_SOURCE, matchedBy: result.matchedBy },
  });
  return {
    status: result.status,
    matched_by: result.matchedBy,
    contact: contactOut(result.contact, result.accountName),
  };
}

type Activity = typeof activities.$inferSelect;
type CallMeta = {
  source: string;
  externalId: string;
  durationSeconds: number | null;
  urgency: string | null;
  transcriptUrl: string | null;
  occurredAt: string;
};

export function activityOut(activity: Activity) {
  const meta = (activity.metadata ?? {}) as Partial<CallMeta> & { summary?: string | null };
  return {
    id: activity.id,
    type: activity.type,
    contact_id: activity.contactId,
    account_id: activity.accountId,
    direction: activity.direction,
    timestamp: meta.occurredAt ?? activity.createdAt.toISOString(),
    duration_seconds: meta.durationSeconds ?? null,
    summary: meta.summary ?? null,
    urgency: meta.urgency ?? null,
    recording_url: activity.callRecordingUrl,
    transcript_url: meta.transcriptUrl ?? null,
    external_id: meta.externalId ?? null,
    source: meta.source ?? null,
  };
}

function callBody(input: {
  summary: string | null; durationSeconds: number | null; urgency: string | null;
  recordingUrl: string | null; transcriptUrl: string | null;
}): string {
  const details = [
    input.durationSeconds !== null ? `Duration: ${formatDuration(input.durationSeconds)}` : null,
    input.urgency ? `Urgency: ${input.urgency}` : null,
  ].filter(Boolean).join(" · ");
  return [
    input.summary,
    details || null,
    input.recordingUrl ? `Recording: ${input.recordingUrl}` : null,
    input.transcriptUrl ? `Transcript: ${input.transcriptUrl}` : null,
  ].filter(Boolean).join("\n\n");
}

export async function logCall(orgId: string, tokenId: string, input: CallActivityInput) {
  const externalMessageId = `${ACTIVITY_EXTERNAL_PREFIX}${input.external_id}`;
  const result = await db.transaction(async (tx) => {
    await lock(tx, `api-activity:${orgId}:${externalMessageId}`);
    const [existing] = await tx.select().from(activities).where(and(
      eq(activities.orgId, orgId), eq(activities.externalMessageId, externalMessageId),
    ));

    // A retried or updated call stays on its original contact.
    let contact: Contact | undefined;
    if (!existing && input.contact_id) {
      [contact] = await tx.select().from(contacts).where(and(
        eq(contacts.id, input.contact_id), eq(contacts.orgId, orgId), eq(contacts.isActive, true),
      ));
    } else if (!existing) {
      contact = (await findContact(tx, orgId, input.contact_phone, input.contact_email))?.contact;
    }
    if (!existing && !contact) {
      throw new ExternalApiError(404, "contact_not_found",
        "No matching contact. Call POST /api/v1/contacts/upsert first, then log the call.");
    }

    const prior = (existing?.metadata ?? {}) as Partial<CallMeta> & { summary?: string | null };
    const meta = {
      ...prior,
      source: NEXIS_SOURCE,
      externalId: input.external_id,
      occurredAt: new Date(input.timestamp).toISOString(),
      durationSeconds: input.duration_seconds ?? prior.durationSeconds ?? null,
      urgency: input.urgency ?? prior.urgency ?? null,
      transcriptUrl: input.transcript_url ?? prior.transcriptUrl ?? null,
      summary: input.summary ?? prior.summary ?? null,
    };
    const recordingUrl = input.recording_url ?? existing?.callRecordingUrl ?? null;
    const values = {
      type: "call",
      direction: input.direction,
      subject: `${input.direction === "inbound" ? "Inbound" : "Outbound"} call (${NEXIS_SOURCE})`,
      body: callBody({
        summary: meta.summary, durationSeconds: meta.durationSeconds, urgency: meta.urgency,
        recordingUrl, transcriptUrl: meta.transcriptUrl,
      }),
      callRecordingUrl: recordingUrl,
      metadata: meta,
      createdAt: new Date(input.timestamp),
    };
    if (existing) {
      const [activity] = await tx.update(activities).set(values)
        .where(and(eq(activities.id, existing.id), eq(activities.orgId, orgId))).returning();
      return { status: "updated" as const, activity };
    }
    const [activity] = await tx.insert(activities).values({
      ...values,
      orgId,
      accountId: contact!.accountId,
      contactId: contact!.id,
      externalMessageId,
      createdByUserId: null,
    }).returning();
    return { status: "created" as const, activity };
  });
  await appendAuditEvent({
    orgId, actorApiTokenId: tokenId,
    action: result.status === "created" ? "activity.created" : "activity.updated",
    entityType: "activity", entityId: result.activity.id,
    metadata: { source: NEXIS_SOURCE, type: "call" },
  });
  return { status: result.status, activity: activityOut(result.activity) };
}
