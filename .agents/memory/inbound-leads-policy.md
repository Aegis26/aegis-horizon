---
name: Lead Radar intake policy
description: User-approved organization binding, visibility and future multi-key scope.
---

Bind the single Lead Radar key only to Aegis Cyber Defense, Inc via server-side
`INBOUND_LEADS_ORG_ID`; never accept tenant identity from request data.
New inbound leads must remain unassigned in a queue visible to every organization
role, including viewers. Do not create Accounts or Contacts until claim or manager
assignment. Flag existing-account domain matches and preserve existing Accounts.

**Why:** The user retained server-side organization isolation but replaced the
management-only intake policy with an all-role lead queue.

**How to apply:** Keep the single-org release scoped to environment configuration.
Structure authentication for a future table of hashed API keys, each tied to
one organization, but do not implement multi-customer key management until asked.

Retain inbound request logs for 90 days, with automatic cleanup.

**Why:** The user explicitly approved this retention period before the first push.

**How to apply:** Expire only request logs, never CRM records or idempotency data;
keep the production migration and retention instructions consistent.

Queue-provisioned Accounts and Contacts must follow the receiving assignee after
return/reclaim, while unrelated matched client entities keep their ownership.

**Why:** A rep who receives a returned lead must be able to work and qualify it
without widening the ordinary CRM row-access policy or duplicating a client.

**How to apply:** Require explicit provisioning provenance; a domain match alone
does not authorize ownership transfer. Preserve original creator attribution.

Re-sent external_ids only fill empty fields (lead, linked Account contacts, Account
main phone) and never overwrite user data; automated enrichment must not mark a
queue lead as worked (DB trigger honors a transaction-local flag).

**Why:** The user asked (2026-12-03) for Lead Radar to enrich claimed/converted
leads without clobbering rep edits.

**How to apply:** Any new Radar-driven write to leads or linked Accounts must
set the flag and tag activities with metadata source `lead_radar`.

## Contact sync and provenance (Dec 2026)
- Lead Radar contact details reach Account → Contacts only from structured fields (contact_name/email/phone, website, city, state); never parse talking points. **Why:** the user asked.
- No person name → one labelled "Main Office" general contact (`contactKind: general_office`); never split a company name into a fake person.
- Production has no DB access path (no TCP proxy; don't add one). One-off record repairs run as guarded, ledgered startup fixes (`lead_radar_data_fixes` table) and report IDs/field names only via Railway deploy logs.
- Older production Radar leads may carry contact info only inside talking points, with structured contact fields empty — verify via a diagnostic before assuming stored fields exist.

## Re-send outcomes (decided 2026-12-05)
- Intake response reports `outcome` (queued / already_queued / already_claimed / rejected) + reason; `visible_in_queue` must use the same predicate as the Queued view.
- Deleted or dismissed leads are a person's decision: a re-send re-queues them only when its `detected_at` is newer than the deletion/dismissal; otherwise 409 rejected and nothing is written.
- **Why:** plain "200 updated" hid that 19 resent leads were bulk-deleted; user asked for provable outcomes without undoing claims.
- Scores: `lead_score` 0-100 preferred; legacy `score` 1-10 stored/ranked as x10. Keep one 0-100 scale everywhere.
