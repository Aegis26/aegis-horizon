# Aegis Horizon External API

This API lets other Aegis apps, such as Aegis Nexis (the AI receptionist), send contacts and call activity into Aegis Horizon.

- **Base URL:** `https://aegishz.com`
- **Format:** JSON request and response bodies (`Content-Type: application/json`, 64 KB max)
- **Version prefix:** `/api/v1`

| Method | Path | Permission | Purpose |
| --- | --- | --- | --- |
| `POST` | `/api/v1/contacts/upsert` | `contacts:write` | Create a contact or update the matching one |
| `POST` | `/api/v1/activities` | `activities:write` | Log a call on a contact |

Lead Radar uses its own endpoint, `POST /api/v1/inbound/leads`, documented in [Lead Radar intake](#lead-radar-intake) at the end of this page. The lead batch endpoint (`POST /api/orgs/{orgId}/leads/batch`, `leads:write`) is separate and not covered here.

---

## Authentication

Each API key belongs to **one organization**. Every record a key creates or reads is in that organization. Requests never include an organization ID.

### Create a key

1. Sign in to Horizon as the organization **Owner**.
2. Go to **Settings → API & Webhooks → API Tokens → New Token**.
3. Name it (for example, `Aegis Nexis`). Select **Create/update contacts** and **Log call activities**.
4. Copy the key right away. It is shown **only once**. Horizon stores only a SHA-256 hash.

To stop a key from working, click **Revoke** next to it. Revocation takes effect on the next request. Revoked keys stay listed with a **Revoked** label.

### Send the key

```
Authorization: Bearer <YOUR_API_KEY>
```

Keys start with `aegis_`. Store the key as a secret in the calling app, never in source code.

---

## Rate limits

Each key allows **60 requests per minute** by default. The counter resets at the start of each clock minute (UTC). Every authenticated response includes:

| Header | Meaning |
| --- | --- |
| `X-RateLimit-Limit` | Requests allowed per minute for this key |
| `X-RateLimit-Remaining` | Requests left in the current minute |

When the limit is exceeded, Horizon returns `429` with a `Retry-After` header (seconds). Wait that long, then retry.

---

## Duplicate handling

Retries never create duplicate records. Horizon uses three protections:

1. **Contact matching.** `contacts/upsert` first looks for an active contact with the same phone number, then one with the same email (case-insensitive). If both match different contacts, the phone match wins. Phone matching ignores formatting, so `+15125550100` matches a stored `(512) 555-0100`. Concurrent requests for the same new caller produce one contact.
2. **Call `external_id`.** Each call has a unique `external_id` (the Nexis call ID) within the organization. Sending the same `external_id` again updates that call instead of creating another. This lets Nexis add a transcript URL or summary later.
3. **`Idempotency-Key` header (optional, both endpoints).** Send a unique value (1–255 characters, such as a UUID) with each logical request. If the same key is sent again with the same body within 24 hours, Horizon returns the original response with the header `Idempotent-Replayed: true` and does not run the request again.
   - Same key, different body → `422 idempotency_key_reused`
   - Same key while the first request is still running → `409 request_in_progress` (retry shortly)
   - Keys are scoped to the API key that sent them. Failed requests (4xx from validation/not found, or 5xx) do not save the key, so the request can be retried with the same key.

---

## POST /api/v1/contacts/upsert

Creates a contact, or updates the contact matched by `phone` or `email`.

### Request body

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `phone` | string | one of `phone`/`email` | E.164 format, e.g. `+15125550100` |
| `email` | string | one of `phone`/`email` | Stored lowercase |
| `name` | string | no | Full name. Split into first name and the rest as last name |
| `first_name` | string | no | Used instead of `name` when provided |
| `last_name` | string | no | Used instead of `name` when provided |
| `company` | string | no | See "Accounts" below |
| `title` | string | no | Job title |
| `address` | object | no | `street`, `city`, `state`, `postal_code`, `country` (all optional strings) |
| `tags` | string[] | no | Up to 50. Added to existing tags; never removes tags |

Unknown fields are rejected. `source` is always set to `"Aegis Nexis"` on contacts this API creates.

**Update rules for an existing contact:** only fields you send are changed. Omitted fields keep their current values. A contact that already had a different source keeps it.

**Accounts:** every Horizon contact belongs to an account. On creation, if `company` matches an active account name (case-insensitive) the contact is added to it; otherwise a new account is created with that name. Without `company`, a new account is created using the caller's name. Updating an existing contact never moves it to a different account.

**Visibility:** contacts and accounts created by the API have no owner, so Owners, Admins, and Managers see them first and can assign them.

### Example

```bash
curl -X POST https://aegishz.com/api/v1/contacts/upsert \
  -H "Authorization: Bearer <YOUR_API_KEY>" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: 5f0c2a8e-1b7d-4c1e-9a2f-6d3b8e4f7a10" \
  -d '{
    "phone": "+15125550100",
    "email": "jane@example.com",
    "name": "Jane Doe",
    "company": "Doe Plumbing",
    "address": { "street": "100 Main St", "city": "Austin", "state": "TX", "postal_code": "78701", "country": "US" },
    "tags": ["new-caller", "water-heater"]
  }'
```

### Response — `201 Created` (new) or `200 OK` (updated)

```json
{
  "status": "created",
  "matched_by": null,
  "contact": {
    "id": "8a6f1c5e-2b3d-4e7f-9a10-1b2c3d4e5f60",
    "account_id": "0d9e8f7a-6b5c-4d3e-2f1a-0b9c8d7e6f50",
    "first_name": "Jane",
    "last_name": "Doe",
    "email": "jane@example.com",
    "phone": "+15125550100",
    "title": null,
    "company": "Doe Plumbing",
    "address": { "street": "100 Main St", "city": "Austin", "state": "TX", "postal_code": "78701", "country": "US" },
    "tags": ["new-caller", "water-heater"],
    "source": "Aegis Nexis",
    "created_at": "2026-11-27T15:04:05.123Z",
    "updated_at": "2026-11-27T15:04:05.123Z"
  }
}
```

`status` is `"created"` or `"updated"`. `matched_by` is `"phone"`, `"email"`, or `null` (new contact).

---

## POST /api/v1/activities

Logs a call on a contact. The call appears on the contact's account timeline in Horizon.

### Request body

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `type` | string | yes | Must be `"call"` |
| `external_id` | string | yes | Nexis call ID, up to 200 characters. Unique per organization |
| `contact_id` | uuid | one of the three contact fields | Horizon contact ID (from `contacts/upsert`) |
| `contact_phone` | string | one of the three contact fields | E.164. Matched like `contacts/upsert` |
| `contact_email` | string | one of the three contact fields | Matched case-insensitively |
| `direction` | string | yes | `"inbound"` or `"outbound"` |
| `timestamp` | string | yes | ISO 8601 with timezone, e.g. `2026-11-27T15:04:05Z` |
| `duration_seconds` | integer | no | 0–86400 |
| `summary` | string | no | Up to 10,000 characters |
| `urgency` | string | no | Free text up to 50 characters, stored lowercase. Suggested: `low`, `normal`, `high`, `emergency` |
| `recording_url` | string | no | `http`/`https` URL |
| `transcript_url` | string | no | `http`/`https` URL |

The contact must already exist; this endpoint does not create contacts. Call `contacts/upsert` first. If no contact matches, the response is `404 contact_not_found`.

**Repeated `external_id`:** the existing call is updated with the new values. Fields you omit keep their stored values. The call stays on its original contact.

### Example

```bash
curl -X POST https://aegishz.com/api/v1/activities \
  -H "Authorization: Bearer <YOUR_API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{
    "type": "call",
    "external_id": "nexis-call-7f3a91",
    "contact_phone": "+15125550100",
    "direction": "inbound",
    "timestamp": "2026-11-27T15:04:05Z",
    "duration_seconds": 192,
    "summary": "Caller reports a leaking water heater and wants a visit tomorrow morning.",
    "urgency": "high",
    "recording_url": "https://nexis.example.com/recordings/7f3a91.mp3",
    "transcript_url": "https://nexis.example.com/transcripts/7f3a91"
  }'
```

### Response — `201 Created` (new) or `200 OK` (existing `external_id` updated)

```json
{
  "status": "created",
  "activity": {
    "id": "3c2b1a09-8f7e-4d6c-5b4a-39281706f5e4",
    "type": "call",
    "contact_id": "8a6f1c5e-2b3d-4e7f-9a10-1b2c3d4e5f60",
    "account_id": "0d9e8f7a-6b5c-4d3e-2f1a-0b9c8d7e6f50",
    "direction": "inbound",
    "timestamp": "2026-11-27T15:04:05.000Z",
    "duration_seconds": 192,
    "summary": "Caller reports a leaking water heater and wants a visit tomorrow morning.",
    "urgency": "high",
    "recording_url": "https://nexis.example.com/recordings/7f3a91.mp3",
    "transcript_url": "https://nexis.example.com/transcripts/7f3a91",
    "external_id": "nexis-call-7f3a91",
    "source": "Aegis Nexis"
  }
}
```

---

## Errors

Every error is JSON:

```json
{
  "error": "Request body is invalid",
  "code": "validation_error",
  "details": [
    { "field": "phone", "message": "phone must be E.164, e.g. +15125550100" }
  ]
}
```

`details` appears only on validation errors.

| HTTP | `code` | Meaning | What to do |
| --- | --- | --- | --- |
| 400 | `invalid_json` | Body is not valid JSON | Fix the body |
| 400 | `validation_error` | A field is missing, has the wrong type, or is unknown | See `details` |
| 400 | `invalid_idempotency_key` | `Idempotency-Key` is empty or over 255 characters | Fix the header |
| 401 | `missing_api_key` | No `Authorization: Bearer` header | Send the key |
| 401 | `invalid_api_key` | Key is wrong, expired, or revoked | Create a new key |
| 403 | `insufficient_permissions` | Key lacks the endpoint's permission | Create a key with that permission |
| 404 | `contact_not_found` | `activities` could not find the contact | Upsert the contact first |
| 404 | `not_found` | Unknown endpoint | Check the path |
| 409 | `request_in_progress` | Same `Idempotency-Key` is still processing | Retry after a short wait |
| 409 | `idempotency_conflict` | Rare race while a key is reset | Retry |
| 409 | — | Organization deletion is in progress | Do not retry |
| 413 | `payload_too_large` | Body over 64 KB | Shorten the body (send long transcripts as `transcript_url`) |
| 415 | `unsupported_media_type` | `Content-Type` is not `application/json` | Set the header |
| 422 | `idempotency_key_reused` | Same `Idempotency-Key` with a different body | Use a new key |
| 429 | `rate_limited` | Over the per-minute limit | Wait `Retry-After` seconds |
| 500 | `internal_error` | Unexpected server error | Retry with backoff |
| 503 | — | Organization is temporarily busy | Retry with backoff |

**Retry guidance:** retry `409 request_in_progress`, `429`, `500`, and `503` with exponential backoff, reusing the same `Idempotency-Key` and `external_id`. Do not retry other `4xx` errors without changing the request.

---

## Recommended Nexis flow

For each completed call:

1. `POST /api/v1/contacts/upsert` with the caller's phone (and any name, email, company, address, tags collected). Keep the returned `contact.id`.
2. `POST /api/v1/activities` with `contact_id`, the Nexis call ID as `external_id`, and the call details.
3. When a transcript or recording becomes available later, send the same activity again with the same `external_id` and the new URLs.

---

## Lead Radar intake

`POST https://aegishz.com/api/v1/inbound/leads`

Sends one scored lead into the shared **Lead Queue** of the organization configured on the server. Every member of that organization sees it in **Lead Queue → Queued** until someone claims it or a manager assigns it. Intake never creates Accounts or contacts; an Account is matched or created only when a person claims the lead.

### Authentication and limits

- Header `X-API-Key: <LEAD_RADAR_KEY>` (the server's `INBOUND_LEADS_API_KEY`). Not the `aegis_` Bearer tokens above.
- `Content-Type: application/json`, 64 KB max, 120 requests per minute (`429` with `Retry-After`).
- `GET /api/v1/inbound/health` with the same header returns `{"ok": true}`.

### Request body

Unknown fields are rejected.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `external_id` | string | yes | Radar's stable ID for the lead, 1–200 chars. **Reuse it on every re-send**; never mint a new one for the same lead |
| `lead_type` | string | yes | `web_dev`, `cyber`, or `both` |
| `company_name` | string | yes | 1–300 chars |
| `source` | string | yes | Radar source name, 1–200 chars |
| `signal_summary` | string | yes | 1–4000 chars |
| `detected_at` | string | yes | ISO 8601 with timezone. Also decides re-qualification (see outcomes) |
| `lead_score` | integer | one of `lead_score`/`score` | **0–100.** Preferred |
| `score` | integer | one of `lead_score`/`score` | Legacy **1–10** (existing cyber leads). Stored and ranked as `score × 10`. Ignored for ranking when `lead_score` is also sent |
| `score_reasons` | string[] | no | Up to 20 reasons, each 1–500 chars. Shown as "Why this score" |
| `audit_url` | string | no | `http`/`https` link to the Radar audit/report. Shown as "Open audit" |
| `website` | string | no | `http`/`https` URL. Used to flag an existing Account |
| `city`, `state`, `industry` | string | no | Up to 200 chars each |
| `employee_estimate` | integer | no | ≥ 0 |
| `contact_name` | string | no | Verified person. Omit when there is no named person |
| `contact_email` | string | no | Valid email |
| `contact_phone` | string | no | Up to 80 chars |
| `contact_source_url` | string | no | Page where the contact details were verified |
| `source_url` | string | no | Page where the signal was found |
| `suggested_offer` | string | no | Up to 2000 chars |
| `talking_points` | string[] | no | Up to 30, each 1–1000 chars. Put citations in `source_url`/`contact_source_url`, not here |

### Response

Every response from `/leads` has this shape:

```json
{
  "outcome": "queued",
  "lead_id": "6f1c2a8e-1b7d-4c1e-9a2f-6d3b8e4f7a10",
  "reason": "created",
  "visible_in_queue": true,
  "lead_status": "queued",
  "score": 87,
  "status": "created"
}
```

| Field | Meaning |
| --- | --- |
| `outcome` | `queued`, `already_queued`, `already_claimed`, or `rejected` |
| `lead_id` | Horizon lead ID. Stable across re-sends. `null` only when the request itself was rejected (bad key, bad body, rate limit) |
| `reason` | Why, for every outcome except `already_queued` (`null`). Values below |
| `visible_in_queue` | `true` when the lead is in the shared Queued view right now |
| `lead_status` | Horizon status: `queued`, `working`, `qualified`, `dismissed`, … |
| `score` | Stored score on the 0–100 scale |
| `status` | Deprecated (`created`/`updated`). Use `outcome` |

| HTTP | `outcome` | `reason` | Meaning | What Radar should do |
| --- | --- | --- | --- | --- |
| 201 | `queued` | `created` | New lead added to the queue | Nothing |
| 200 | `queued` | `requalified_after_deleted` / `requalified_after_dismissed` | Lead had been deleted or dismissed in Horizon; this send's `detected_at` is newer, so it is back in the queue with the same ID, unclaimed | Nothing |
| 200 | `queued` | `added_to_queue` | Lead existed but was unclaimed and outside the queue (older record); now queued | Nothing |
| 200 | `already_queued` | `null` | Already waiting in the queue. Empty fields were filled; score and summary refreshed | Nothing |
| 200 | `already_claimed` | `claimed_or_assigned` / `converted_to_opportunity` | A person owns it. Empty fields were filled; never re-queued, nothing a person entered is overwritten | Do not resend unless the lead changes |
| 409 | `rejected` | `deleted_in_horizon: removed <time>; send a newer detected_at to re-qualify` (or `dismissed_in_horizon: …`) | A person deleted or dismissed it after this signal. Nothing was changed | Only resend with the **same** `external_id` and a `detected_at` later than `<time>` when there is a genuinely new signal |
| 400 | `rejected` | `validation_failed`, `invalid_json`, `invalid_content_type` | Body problem; `errors: [{field, message}]` lists each | Fix the body |
| 401 | `rejected` | `unauthorized` | Wrong or missing `X-API-Key` | Fix the key |
| 429 | `rejected` | `rate_limited` | Over 120/min | Wait `Retry-After` seconds, retry |
| 503 | — | — | `{"error": "Lead intake unavailable; retry later"}` | Retry with backoff, same body |

Re-sends only fill fields that are empty in Horizon. Names, emails, phones and notes a person entered are never overwritten. Re-queueing clears the claim and removes a link to an Account that has since been deleted; it keeps the lead ID, contact details and edits.

### Example

```bash
curl -sS -X POST https://aegishz.com/api/v1/inbound/leads \
  -H "X-API-Key: $LEAD_RADAR_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "external_id": "radar-7f3a91",
    "lead_type": "cyber",
    "company_name": "Example Pediatrics PLLC",
    "website": "https://examplepeds.com",
    "city": "San Antonio",
    "state": "TX",
    "source": "hhs_breach_portal",
    "source_url": "https://ocrportal.hhs.gov/ocr/breach",
    "signal_summary": "Reported a 455-record breach on Nov 20.",
    "lead_score": 87,
    "score_reasons": ["Breach disclosed in the last 30 days", "No security vendor listed"],
    "audit_url": "https://radar.example.com/audits/7f3a91",
    "contact_phone": "+12105550100",
    "detected_at": "2026-12-04T15:00:00Z"
  }'
```
