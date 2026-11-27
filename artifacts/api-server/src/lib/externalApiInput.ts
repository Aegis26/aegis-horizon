import { z } from "zod";

/**
 * Request validation for the public /api/v1 contacts and activities
 * endpoints. Kept free of database imports so it can be unit tested alone.
 */

export const E164 = /^\+[1-9]\d{7,14}$/;

const text = (max: number) => z.string().trim().min(1).max(max);
const httpUrl = z.string().trim().max(2000).url().refine((value) => {
  const url = new URL(value);
  return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password;
}, "Must be an HTTP or HTTPS URL without credentials");

const addressInput = z.object({
  street: text(500).optional(),
  city: text(200).optional(),
  state: text(100).optional(),
  postal_code: text(40).optional(),
  country: text(100).optional(),
}).strict();

export const contactUpsertInput = z.object({
  phone: z.string().trim().regex(E164, "phone must be E.164, e.g. +15125550100").optional(),
  email: z.string().trim().toLowerCase().email().max(320).optional(),
  name: text(400).optional(),
  first_name: text(200).optional(),
  last_name: text(200).optional(),
  company: text(300).optional(),
  title: text(300).optional(),
  address: addressInput.optional(),
  tags: z.array(text(100)).max(50).optional(),
}).strict().refine((v) => v.phone !== undefined || v.email !== undefined, {
  message: "phone or email is required",
  path: ["phone"],
});
export type ContactUpsertInput = z.infer<typeof contactUpsertInput>;
export type ContactAddress = z.infer<typeof addressInput>;

export const callActivityInput = z.object({
  type: z.literal("call"),
  external_id: text(200),
  contact_id: z.string().uuid().optional(),
  contact_phone: z.string().trim().regex(E164, "contact_phone must be E.164, e.g. +15125550100").optional(),
  contact_email: z.string().trim().toLowerCase().email().max(320).optional(),
  direction: z.enum(["inbound", "outbound"]),
  timestamp: z.string().datetime({ offset: true }),
  duration_seconds: z.number().int().min(0).max(86400).optional(),
  summary: text(10000).optional(),
  urgency: z.string().trim().toLowerCase().min(1).max(50).optional(),
  recording_url: httpUrl.optional(),
  transcript_url: httpUrl.optional(),
}).strict().refine(
  (v) => v.contact_id !== undefined || v.contact_phone !== undefined || v.contact_email !== undefined,
  { message: "contact_id, contact_phone, or contact_email is required", path: ["contact_id"] },
);
export type CallActivityInput = z.infer<typeof callActivityInput>;

/** Digits used to match an E.164 number against stored phone strings. */
export function phoneMatchDigits(e164: string): string[] {
  const digits = e164.replace(/\D/g, "");
  // North American numbers are often stored without the leading country code.
  return digits.startsWith("1") && digits.length === 11 ? [digits, digits.slice(1)] : [digits];
}

/** Splits the supplied name fields into the CRM's first/last name columns. */
export function contactName(input: Pick<ContactUpsertInput, "name" | "first_name" | "last_name">):
  { firstName: string; lastName: string } | null {
  if (input.first_name || input.last_name) {
    return { firstName: input.first_name ?? "", lastName: input.last_name ?? "" };
  }
  if (!input.name) return null;
  const [firstName, ...rest] = input.name.split(/\s+/);
  return { firstName, lastName: rest.join(" ") };
}

export function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60), s = seconds % 60;
  return m ? `${m}m ${s}s` : `${s}s`;
}

export function validationDetails(error: z.ZodError) {
  return error.issues.map((issue) => ({ field: issue.path.join(".") || null, message: issue.message }));
}
