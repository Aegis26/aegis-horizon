import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { callActivityInput, contactName, contactUpsertInput, phoneMatchDigits } from "../lib/externalApiInput";

test("external API input validation", () => {
  assert.ok(contactUpsertInput.safeParse({ phone: "+15125550100" }).success);
  assert.ok(contactUpsertInput.safeParse({ email: "A@Example.com" }).success);
  assert.equal(contactUpsertInput.safeParse({ name: "No identifiers" }).success, false);
  assert.equal(contactUpsertInput.safeParse({ phone: "512-555-0100" }).success, false);
  assert.equal(contactUpsertInput.safeParse({ phone: "+15125550100", org_id: randomUUID() }).success, false);
  assert.deepEqual(phoneMatchDigits("+15125550100"), ["15125550100", "5125550100"]);
  assert.deepEqual(phoneMatchDigits("+442071838750"), ["442071838750"]);
  assert.deepEqual(contactName({ name: "Mary Ann Smith" }), { firstName: "Mary", lastName: "Ann Smith" });
  const call = {
    type: "call", external_id: "c1", contact_phone: "+15125550100", direction: "inbound",
    timestamp: "2026-11-27T15:04:05Z",
  };
  assert.ok(callActivityInput.safeParse(call).success);
  for (const patch of [{ type: "email" }, { direction: "sideways" }, { timestamp: "yesterday" },
    { duration_seconds: -1 }, { recording_url: "javascript:alert(1)" }, { external_id: "" },
    { contact_phone: undefined }]) {
    assert.equal(callActivityInput.safeParse({ ...call, ...patch }).success, false);
  }
});

test("contacts upsert and call activities are authenticated, idempotent and org-scoped", {
  skip: process.env.RUN_EXTERNAL_API_INTEGRATION !== "1",
}, async () => {
  assert.notEqual(process.env.NODE_ENV, "production", "Development DB only");
  const { pool } = await import("@workspace/db");
  const { ensureOrganizationDeletionLedgerSchema } = await import("../lib/organizationDeletionSchema");
  const { ensureContactSchema } = await import("../lib/contactSchema");
  const { ensureExternalApiSchema } = await import("../lib/externalApiSchema");
  await ensureOrganizationDeletionLedgerSchema();
  await ensureContactSchema();
  await ensureExternalApiSchema();
  await ensureExternalApiSchema(); // Safe on repeated startups.
  const express = (await import("express")).default;
  const { default: router } = await import("./externalApi");
  const app = express();
  app.use("/api/v1", router);
  const server = createServer(app);
  const orgId = randomUUID(), otherOrg = randomUUID();
  const tokens: Record<string, string> = {};
  const makeToken = async (name: string, org: string, permissions: string[], limit = 1000) => {
    const plaintext = `aegis_${randomBytes(32).toString("base64url")}`;
    const hash = createHash("sha256").update(plaintext).digest("hex");
    await pool.query(
      `INSERT INTO api_tokens (org_id, name, token_prefix, token_hash, permissions, rate_limit_per_minute)
       VALUES ($1, $2, $3, $4, $5, $6)`, [org, name, plaintext.slice(0, 14), hash, permissions, limit]);
    tokens[name] = plaintext;
  };
  try {
    for (const id of [orgId, otherOrg]) {
      await pool.query("INSERT INTO organizations (id, name, slug, plan) VALUES ($1, 'Synthetic API test', $2, 'professional')", [id, `extapi-${id}`]);
    }
    await makeToken("full", orgId, ["contacts:write", "activities:write"]);
    await makeToken("leadsOnly", orgId, ["leads:write"]);
    await makeToken("other", otherOrg, ["contacts:write", "activities:write"]);
    await makeToken("tiny", orgId, ["contacts:write"], 2);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}/api/v1`;
    const post = async (path: string, body: unknown, token = tokens.full, headers: Record<string, string> = {}) => {
      const r = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
      return { status: r.status, headers: r.headers, body: await r.json() as Record<string, any> };
    };

    // Authentication, permissions, and JSON errors.
    assert.equal((await post("/contacts/upsert", { phone: "+15125550100" }, "")).body.code, "missing_api_key");
    assert.equal((await post("/contacts/upsert", { phone: "+15125550100" }, "aegis_wrong")).body.code, "invalid_api_key");
    const forbidden = await post("/contacts/upsert", { phone: "+15125550100" }, tokens.leadsOnly);
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.body.code, "insufficient_permissions");
    const badJson = await post("/contacts/upsert", "{bad", tokens.full);
    assert.equal(badJson.status, 400);
    assert.equal(badJson.body.code, "invalid_json");
    const invalid = await post("/contacts/upsert", { phone: "5125550100" });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, "validation_error");
    assert.equal(invalid.body.details[0].field, "phone");
    assert.equal((await post("/nope", {})).status, 404);

    // Create, then match on phone (including legacy formatted numbers) and email.
    const created = await post("/contacts/upsert", {
      phone: "+15125550100", name: "Jane Caller", company: "Synthetic Plumbing",
      address: { street: "1 Main St", city: "Austin", state: "TX", postal_code: "78701" }, tags: ["new-caller"],
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.status, "created");
    assert.equal(created.body.contact.source, "Aegis Nexis");
    const contactId = created.body.contact.id;
    const updated = await post("/contacts/upsert", { phone: "+15125550100", email: "jane@synthetic.invalid", tags: ["vip"] });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.matched_by, "phone");
    assert.equal(updated.body.contact.id, contactId);
    assert.deepEqual(updated.body.contact.tags, ["new-caller", "vip"]);
    assert.equal(updated.body.contact.first_name, "Jane");
    const byEmail = await post("/contacts/upsert", { email: "JANE@synthetic.invalid", title: "Owner" });
    assert.equal(byEmail.body.matched_by, "email");
    assert.equal(byEmail.body.contact.id, contactId);
    await pool.query("UPDATE contacts SET phone='(512) 555-0100' WHERE id=$1", [contactId]);
    assert.equal((await post("/contacts/upsert", { phone: "+15125550100" })).body.contact.id, contactId);

    // Concurrent first calls from one new number create exactly one contact.
    const burst = await Promise.all(Array.from({ length: 5 }, () => post("/contacts/upsert", { phone: "+15125550199" })));
    assert.equal(new Set(burst.map((r) => r.body.contact.id)).size, 1);
    assert.equal(burst.filter((r) => r.status === 201).length, 1);

    // Another organization's key never sees this organization's contacts.
    const isolated = await post("/contacts/upsert", { phone: "+15125550100" }, tokens.other);
    assert.equal(isolated.status, 201);
    assert.notEqual(isolated.body.contact.id, contactId);

    // Idempotency-Key replay and misuse.
    const idem = { "Idempotency-Key": `k-${randomUUID()}` };
    const first = await post("/contacts/upsert", { email: "idem@synthetic.invalid" }, tokens.full, idem);
    const replay = await post("/contacts/upsert", { email: "idem@synthetic.invalid" }, tokens.full, idem);
    assert.equal(first.status, 201);
    assert.equal(replay.status, 201);
    assert.equal(replay.headers.get("idempotent-replayed"), "true");
    assert.deepEqual(replay.body, first.body);
    const reused = await post("/contacts/upsert", { email: "other@synthetic.invalid" }, tokens.full, idem);
    assert.equal(reused.status, 422);
    assert.equal(reused.body.code, "idempotency_key_reused");

    // Calls: create, retry by external_id, unknown contact, org isolation.
    const call = {
      type: "call", external_id: `nexis-${randomUUID()}`, contact_phone: "+15125550100",
      direction: "inbound", timestamp: "2026-11-27T15:04:05Z", duration_seconds: 192,
      summary: "Water heater leaking.", urgency: "High",
      recording_url: "https://nexis.invalid/rec/1.mp3",
    };
    const logged = await post("/activities", call);
    assert.equal(logged.status, 201);
    assert.equal(logged.body.activity.contact_id, contactId);
    assert.equal(logged.body.activity.urgency, "high");
    assert.equal(logged.body.activity.timestamp, "2026-11-27T15:04:05.000Z");
    const retried = await post("/activities", { ...call, transcript_url: "https://nexis.invalid/t/1" });
    assert.equal(retried.status, 200);
    assert.equal(retried.body.status, "updated");
    assert.equal(retried.body.activity.id, logged.body.activity.id);
    assert.equal(retried.body.activity.transcript_url, "https://nexis.invalid/t/1");
    assert.equal(retried.body.activity.recording_url, "https://nexis.invalid/rec/1.mp3");
    const concurrentId = `nexis-${randomUUID()}`;
    const calls = await Promise.all(Array.from({ length: 4 }, () => post("/activities", { ...call, external_id: concurrentId })));
    assert.equal(new Set(calls.map((r) => r.body.activity.id)).size, 1);
    const count = await pool.query("SELECT count(*)::int AS n FROM activities WHERE org_id=$1", [orgId]);
    assert.equal(count.rows[0].n, 2);
    const row = await pool.query("SELECT type, body, created_at FROM activities WHERE id=$1", [logged.body.activity.id]);
    assert.equal(row.rows[0].type, "call");
    assert.match(row.rows[0].body, /Duration: 3m 12s · Urgency: high/);
    const missing = await post("/activities", { ...call, external_id: "x2", contact_phone: "+15125550111" });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, "contact_not_found");
    const crossOrg = await post("/activities", { ...call, external_id: "x3", contact_phone: undefined, contact_id: contactId }, tokens.other);
    assert.equal(crossOrg.status, 404);

    // Revocation and rate limiting.
    await pool.query("UPDATE api_tokens SET revoked_at=now() WHERE token_prefix=$1", [tokens.other.slice(0, 14)]);
    assert.equal((await post("/contacts/upsert", { phone: "+15125550100" }, tokens.other)).status, 401);
    const limited = [];
    for (let i = 0; i < 3; i += 1) limited.push(await post("/contacts/upsert", { phone: "+15125550177" }, tokens.tiny));
    assert.equal(limited[2].status, 429);
    assert.equal(limited[2].body.code, "rate_limited");
    assert.ok(limited[2].headers.get("retry-after"));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await pool.query("DELETE FROM organizations WHERE id=ANY($1::uuid[])", [[orgId, otherOrg]]);
  }
});
