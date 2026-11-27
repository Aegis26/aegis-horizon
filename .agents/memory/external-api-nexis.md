---
name: External API for Aegis Nexis
description: Design rules for the public /api/v1 contacts/activities API used by other Aegis apps.
---

Public /api/v1 writes use the existing per-org `api_tokens` (Bearer, SHA-256 hashed, owner-managed in Settings) with explicit permissions (`contacts:write`, `activities:write`), not env-var keys like Lead Radar.

- Contacts match phone (digits, NANP 10/11 tolerant) before email; updates never move a contact between accounts; API-created rows are unowned (management-only).
- Calls dedupe on org + `external_message_id` prefixed `aegis-nexis:call:`; repeat external_id updates the call.
- Idempotency-Key replays are per token, 24h; failures release the key.
- API_DOCS.md is the external contract; base URL https://aegishz.com (user-specified).

**Why:** user asked for per-org revocable hashed keys and duplicate-proof retries from Nexis.
**How to apply:** extend this router/permission model for new machine endpoints; keep API_DOCS.md in sync.
