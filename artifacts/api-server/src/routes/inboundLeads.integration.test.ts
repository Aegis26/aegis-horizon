import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { websiteDomain, inboundLeadInput, separateProvenance } from "../services/inboundLeads";
import { cleanRadarNote } from "../services/leadRadarDataFixes";

test("Radar provenance stays out of talking points and notes keep user text", () => {
  const { talking_points, provenance } = separateProvenance([
    "Ask about their patient portal security.",
    "Source: https://example.invalid/listing",
    "https://example.invalid/contact",
    "Verified contact via the practice website.",
    "Per the Texas AG report, 455 patients were affected.",
  ]);
  assert.deepEqual(talking_points, ["Ask about their patient portal security.", "Per the Texas AG report, 455 patients were affected."]);
  assert.equal(provenance.length, 3);
  const cleaned = cleanRadarNote("Created by Lead Radar from x\nSummary text.\nhttps://a.invalid/1\nSource: https://a.invalid/2\nCalled them, ask for Dr. Lee (see https://a.invalid/3)");
  assert.equal(cleaned.note, "Created by Lead Radar from x\nSummary text.\nCalled them, ask for Dr. Lee (see https://a.invalid/3)");
  assert.deepEqual(cleaned.moved, ["https://a.invalid/1", "Source: https://a.invalid/2"]);
});

test("Radar validates URLs and non-coercing field types", () => {
  assert.equal(websiteDomain("https://www.Example.com/path"), "example.com");
  assert.equal(websiteDomain("example.com"), "example.com");
  const body = {
    external_id: "unit", lead_type: "cyber", company_name: "Example",
    source: "test", signal_summary: "An example signal.", score: 8,
    detected_at: "2026-11-16T14:00:00Z",
  };
  assert.ok(inboundLeadInput.safeParse(body).success);
  for (const patch of [{ score: "8" }, { score: 11 }, { company_name: " " },
    { org_id: randomUUID() }, { website: "javascript:alert(1)" },
    { source_url: "https://user:password@example.com" }, { detected_at: "yesterday" },
    { employee_estimate: 2.5 }, { contact_email: "not-email" }]) {
    assert.equal(inboundLeadInput.safeParse({ ...body, ...patch }).success, false);
  }
});

test("90-day retention removes only expired log entries", {
  skip: process.env.RUN_INBOUND_INTEGRATION !== "1",
}, async () => {
  assert.notEqual(process.env.NODE_ENV, "production", "Development DB only");
  const { pool } = await import("@workspace/db");
  const { cleanupInboundLeadLogs } = await import("../services/inboundLeadRetention");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // A temp table shadows the real log table on this connection. No existing
    // logs or customer records are touched. now() is stable in the transaction.
    await client.query(`
      CREATE TEMP TABLE inbound_lead_log (
        id text PRIMARY KEY, timestamp timestamptz NOT NULL
      ) ON COMMIT DROP;
      INSERT INTO inbound_lead_log (id, timestamp) VALUES
        ('expired', now() - interval '90 days 1 second'),
        ('boundary', now() - interval '90 days'),
        ('recent', now() - interval '89 days'),
        ('new', now());
    `);
    assert.equal(await cleanupInboundLeadLogs(client), 1);
    const remaining = await client.query("SELECT id FROM inbound_lead_log ORDER BY id");
    assert.deepEqual(remaining.rows.map((r) => r.id), ["boundary", "new", "recent"]);
    assert.equal(await cleanupInboundLeadLogs(client), 0);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

test("Radar intake creates, matches, updates and protects tenant boundaries", {
  skip: process.env.RUN_INBOUND_INTEGRATION !== "1",
}, async () => {
  assert.notEqual(process.env.NODE_ENV, "production", "Development DB only");
  const { pool } = await import("@workspace/db");
  const { ensureInboundLeadSchema } = await import("../lib/inboundLeadSchema");
  const { ensureOrganizationDeletionLedgerSchema } = await import("../lib/organizationDeletionSchema");
  await ensureOrganizationDeletionLedgerSchema();
  await ensureInboundLeadSchema();
  await ensureInboundLeadSchema(); // Safe on subsequent replica/startup runs.
  const orgId = randomUUID(), otherOrg = randomUUID();
  const key = randomBytes(32).toString("hex");
  const originalKey = process.env.INBOUND_LEADS_API_KEY;
  const originalOrg = process.env.INBOUND_LEADS_ORG_ID;
  process.env.INBOUND_LEADS_API_KEY = key;
  process.env.INBOUND_LEADS_ORG_ID = orgId;
  const express = (await import("express")).default;
  const { default: router } = await import("./inboundLeads");
  const app = express();
  app.use("/api/v1/inbound", router);
  const server = createServer(app);
  try {
    for (const id of [orgId, otherOrg]) {
      await pool.query("INSERT INTO organizations (id, name, slug, plan) VALUES ($1, 'Synthetic Radar test', $2, 'professional')", [id, `radar-${id}`]);
    }
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}/api/v1/inbound`;
    const body = {
      external_id: `radar-${randomUUID()}`, lead_type: "both", company_name: "Synthetic Radar Company",
      website: "https://www.synthetic-radar.invalid/path", city: "Austin", state: "TX",
      contact_name: "Test Contact", contact_email: "radar@synthetic.invalid",
      source: "synthetic_test", source_url: "https://synthetic.invalid/signal",
      signal_summary: "Synthetic signal.", talking_points: ["Ask about security"],
      suggested_offer: "Assessment", score: 8, detected_at: "2026-11-16T14:00:00Z",
    };
    const post = (payload: unknown = body, apiKey: string | null = key, contentType = "application/json") =>
      fetch(`${base}/leads`, { method: "POST", headers: {
        ...(apiKey === null ? {} : { "X-API-Key": apiKey }), "Content-Type": contentType,
      }, body: typeof payload === "string" ? payload : JSON.stringify(payload) });
    const otherAccount = randomUUID();
    await pool.query("INSERT INTO accounts (id,org_id,name,website) VALUES ($1,$2,$3,$4)",
      [otherAccount, otherOrg, body.company_name, body.website]);
    assert.equal((await post(body, null)).status, 401);
    assert.equal((await post(body, "wrong")).status, 401);
    assert.equal((await post("{")).status, 400);
    assert.equal((await post(body, key, "text/plain")).status, 400);
    assert.equal((await post({ ...body, orgId: otherOrg })).status, 400);
    assert.equal((await post({ ...body, score: 12 })).status, 400);
    let response = await post();
    assert.equal(response.status, 201);
    const created = await response.json() as { lead_id: string; status: string; outcome: string; visible_in_queue: boolean; score: number };
    assert.deepEqual(Object.keys(created).sort(), ["lead_id", "lead_status", "outcome", "reason", "score", "status", "visible_in_queue"]);
    assert.equal(created.status, "created");
    assert.equal(created.outcome, "queued");
    assert.equal(created.visible_in_queue, true);
    assert.equal(created.score, 80);
    let row = (await pool.query("SELECT * FROM leads WHERE id=$1", [created.lead_id])).rows[0];
    assert.equal(row.org_id, orgId);
    assert.equal(row.assigned_to_user_id, null);
    assert.equal(row.created_by_user_id, null);
    assert.equal(row.status, "queued");
    assert.equal(row.source, "Lead Radar");
    assert.equal(row.metadata.leadRadar.account_id, undefined);
    assert.equal(row.metadata.leadQueue.existingAccountName, null);
    assert.ok(row.metadata.leadRadar.note.includes("Created by Lead Radar from synthetic_test"));
    assert.equal(Number((await pool.query("SELECT count(*) FROM accounts WHERE org_id=$1", [orgId])).rows[0].count), 0);
    assert.equal(Number((await pool.query("SELECT count(*) FROM contacts WHERE org_id=$1", [orgId])).rows[0].count), 0);
    response = await post({ ...body, company_name: "Do not rename", score: 10, signal_summary: "Updated signal.", talking_points: ["Updated point"] });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {status: "updated", lead_id: created.lead_id, outcome: "already_queued",
      reason: null, visible_in_queue: true, lead_status: "queued", score: 100});
    row = (await pool.query("SELECT * FROM leads WHERE id=$1", [created.lead_id])).rows[0];
    assert.equal(row.company, body.company_name);
    assert.equal(row.score, 100);
    assert.equal(row.metadata.leadRadar.signal_summary, "Updated signal.");
    assert.deepEqual(row.metadata.leadRadar.talking_points, ["Updated point"]);
    // Only same-org domain matches are flagged, without entity creation.
    const accountId = randomUUID();
    await pool.query("INSERT INTO accounts (id,org_id,name,website) VALUES ($1,$2,$3,$4)",
      [accountId, orgId, "Current Client", body.website]);
    response = await post({ ...body, external_id: randomUUID(), company_name: "Another spelling", website: "https://synthetic-radar.invalid" });
    assert.equal(response.status, 201);
    const secondId = (await response.json() as { lead_id: string }).lead_id;
    row = (await pool.query("SELECT metadata FROM leads WHERE id=$1", [secondId])).rows[0];
    assert.equal(row.metadata.leadRadar.account_id, undefined);
    assert.equal(row.metadata.leadRadar.contact_id, undefined);
    assert.equal(row.metadata.leadQueue.existingAccountName, "Current Client");
    // Exact-name fallback when no website/contact is provided.
    assert.equal((await post({ ...body, external_id: randomUUID(), website: undefined, contact_name: undefined, contact_email: undefined })).status, 201);
    assert.equal(Number((await pool.query("SELECT count(*) FROM accounts WHERE org_id=$1", [orgId])).rows[0].count), 1);
    const duplicate = { ...body, external_id: randomUUID() };
    const concurrent = await Promise.all(Array.from({ length: 5 }, () => post(duplicate)));
    assert.equal(concurrent.filter((r) => r.status === 201).length, 1);
    assert.equal(concurrent.filter((r) => r.status === 200).length, 4);
    await pool.query("UPDATE inbound_lead_rate SET count=119 WHERE org_id=$1", [orgId]);
    assert.equal((await fetch(`${base}/health`, { headers: { "X-API-Key": key } })).status, 200);
    response = await post();
    assert.equal(response.status, 429);
    assert.ok(response.headers.get("Retry-After"));
    await pool.query("UPDATE inbound_lead_rate SET window_start=now()-interval '61 seconds' WHERE org_id=$1", [orgId]);
    assert.equal((await fetch(`${base}/health`, { headers: { "X-API-Key": key } })).status, 200);
    const logs = (await pool.query("SELECT * FROM inbound_lead_log WHERE org_id=$1", [orgId])).rows;
    for (const result of ["queued", "already_queued", "invalid_body", "healthy", "rate_limited"]) {
      assert.ok(logs.some((l) => l.result === result), `missing log result ${result}`);
    }
    assert.ok(!JSON.stringify(logs).includes(key));
    assert.ok(!JSON.stringify(logs).includes(body.contact_email));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await pool.query("DELETE FROM organizations WHERE id=ANY($1::uuid[])", [[orgId, otherOrg]]);
    if (originalKey === undefined) delete process.env.INBOUND_LEADS_API_KEY; else process.env.INBOUND_LEADS_API_KEY = originalKey;
    if (originalOrg === undefined) delete process.env.INBOUND_LEADS_ORG_ID; else process.env.INBOUND_LEADS_ORG_ID = originalOrg;
  }
});

test("Re-sent Radar leads fill gaps on the lead and its claimed Account without overwriting", {
  skip: process.env.RUN_INBOUND_INTEGRATION !== "1",
}, async () => {
  assert.notEqual(process.env.NODE_ENV, "production", "Development DB only");
  const { pool } = await import("@workspace/db");
  const { ensureInboundLeadSchema } = await import("../lib/inboundLeadSchema");
  const { ensureOrganizationDeletionLedgerSchema } = await import("../lib/organizationDeletionSchema");
  const { actOnQueue } = await import("../services/leadQueue");
  await ensureOrganizationDeletionLedgerSchema();
  await ensureInboundLeadSchema();
  const orgId = randomUUID(), repId = randomUUID();
  const key = randomBytes(32).toString("hex");
  const originalKey = process.env.INBOUND_LEADS_API_KEY;
  const originalOrg = process.env.INBOUND_LEADS_ORG_ID;
  process.env.INBOUND_LEADS_API_KEY = key;
  process.env.INBOUND_LEADS_ORG_ID = orgId;
  const express = (await import("express")).default;
  const { default: router } = await import("./inboundLeads");
  const app = express();
  app.use("/api/v1/inbound", router);
  const server = createServer(app);
  try {
    await pool.query("INSERT INTO organizations (id, name, slug, plan) VALUES ($1, 'Synthetic enrichment', $2, 'professional')", [orgId, `enrich-${orgId}`]);
    await pool.query("INSERT INTO users (id,clerk_id,email,full_name) VALUES ($1,$2,$3,'Enrich rep')", [repId, `enrich:${repId}`, `${repId}@synthetic.invalid`]);
    await pool.query("INSERT INTO org_users (org_id,user_id,role) VALUES ($1,$2,'user')", [orgId, repId]);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const post = async (payload: object) => {
      const r = await fetch(`http://127.0.0.1:${address.port}/api/v1/inbound/leads`, {
        method: "POST", headers: { "X-API-Key": key, "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      return { status: r.status, body: await r.json() as { lead_id: string; status: string } };
    };
    const base = {
      lead_type: "cyber", company_name: "Enrich Co", source: "synthetic_test",
      signal_summary: "Signal.", score: 7, detected_at: "2026-12-01T14:00:00Z",
    };
    const leadRow = async (id: string) => (await pool.query("SELECT * FROM leads WHERE id=$1", [id])).rows[0];
    const contactRows = async (accountId: string) =>
      (await pool.query("SELECT * FROM contacts WHERE account_id=$1 ORDER BY created_at, id", [accountId])).rows;
    const notes = async (accountId: string) =>
      (await pool.query("SELECT * FROM activities WHERE account_id=$1 AND subject='Contact info added by Lead Radar'", [accountId])).rows;

    // 1. Unclaimed lead: empty fields fill, placeholder name becomes the real contact.
    const unclaimed = { ...base, external_id: `enrich-${randomUUID()}` };
    const first = await post(unclaimed);
    assert.equal(first.status, 201);
    let lead = await leadRow(first.body.lead_id);
    // No person: the company name stays whole, never split into a fake person.
    assert.equal(lead.first_name, "Enrich Co");
    assert.equal(lead.last_name, "(main office)");
    assert.equal(lead.email, null);
    const resent = await post({ ...unclaimed, contact_name: "Dana Smith", contact_email: "dana@enrich.invalid",
      contact_phone: "+1 512 555 0100", website: "https://enrich.invalid", city: "Austin", state: "TX" });
    assert.equal(resent.status, 200);
    lead = await leadRow(first.body.lead_id);
    assert.equal(lead.first_name, "Dana");
    assert.equal(lead.last_name, "Smith");
    assert.equal(lead.email, "dana@enrich.invalid");
    assert.equal(lead.phone, "+1 512 555 0100");
    assert.equal(lead.state, "TX");
    assert.equal(lead.metadata.leadRadar.website, "https://enrich.invalid");
    assert.equal(lead.metadata.leadRadar.city, "Austin");
    assert.equal(Number((await pool.query("SELECT count(*) FROM contacts WHERE org_id=$1", [orgId])).rows[0].count), 0);

    // 2. Claimed lead: a new person becomes a Lead Radar Contact with a timeline note.
    const claimedPayload = { ...base, external_id: `enrich-${randomUUID()}`, company_name: "Claimed Co",
      website: "https://claimed.invalid", contact_name: "Ann Lee", contact_email: "ann@claimed.invalid" };
    const claimed = await post(claimedPayload);
    await actOnQueue(orgId, repId, "user", claimed.body.lead_id, { action: "claim" });
    const accountId = (await leadRow(claimed.body.lead_id)).metadata.leadRadar.account_id as string;
    assert.ok(accountId);
    assert.equal((await contactRows(accountId)).length, 1);
    await post({ ...claimedPayload, contact_name: "Bob Ray", contact_email: "bob@claimed.invalid", contact_phone: "512-555-0101" });
    let contacts = await contactRows(accountId);
    assert.equal(contacts.length, 2);
    const bob = contacts.find((c) => c.email === "bob@claimed.invalid");
    assert.equal(bob.first_name, "Bob");
    assert.equal(bob.phone, "512-555-0101");
    assert.equal(bob.owner_user_id, repId);
    assert.equal(bob.metadata.source, "Lead Radar");
    assert.equal(bob.metadata.leadRadarEnrichment.external_id, claimedPayload.external_id);
    assert.equal((await notes(accountId)).length, 1);
    // System notes are not rep work: the claim can still be returned.
    await actOnQueue(orgId, repId, "owner", claimed.body.lead_id, { action: "return" }).catch((e: Error) => {
      assert.fail(`Lead Radar note blocked return: ${e.message}`);
    });
    await actOnQueue(orgId, repId, "user", claimed.body.lead_id, { action: "claim" });

    // 3. Existing Contact (matched by email): only empty fields fill.
    await post({ ...claimedPayload, contact_name: "Someone Else", contact_phone: "512-555-0102" });
    contacts = await contactRows(accountId);
    assert.equal(contacts.length, 2);
    const ann = contacts.find((c) => c.email === "ann@claimed.invalid");
    assert.equal(ann.first_name, "Ann");
    assert.equal(ann.phone, "512-555-0102");
    assert.equal((await notes(accountId)).length, 2);

    // Company-only phone: Account main phone plus one labelled general contact.
    await post({ ...claimedPayload, contact_name: undefined, contact_email: undefined, contact_phone: "512-555-0199" });
    assert.equal((await pool.query("SELECT phone FROM accounts WHERE id=$1", [accountId])).rows[0].phone, "512-555-0199");
    contacts = await contactRows(accountId);
    assert.equal(contacts.length, 3);
    const office = contacts.find((c) => c.metadata.contactKind === "general_office");
    assert.equal(`${office.first_name} ${office.last_name}`, "Main Office");
    assert.equal(office.phone, "512-555-0199");
    assert.equal((await notes(accountId)).length, 3);
    // A name-less business email reuses that same general contact (no duplicate).
    await post({ ...claimedPayload, contact_name: undefined, contact_email: "hello@claimed.invalid", contact_phone: undefined });
    contacts = await contactRows(accountId);
    assert.equal(contacts.length, 3);
    assert.equal(contacts.find((c) => c.id === office.id).email, "hello@claimed.invalid");
    assert.equal((await notes(accountId)).length, 4);

    // 4. User-edited values are preserved everywhere; no-op sends add no note.
    await pool.query("UPDATE contacts SET phone='USER PHONE' WHERE id=$1", [ann.id]);
    await pool.query("UPDATE accounts SET phone='USER MAIN' WHERE id=$1", [accountId]);
    await pool.query("UPDATE leads SET email='user@edited.invalid', first_name='Edited', phone='USER LEAD' WHERE id=$1", [claimed.body.lead_id]);
    await post({ ...claimedPayload, contact_phone: "512-555-0999" });
    await post({ ...claimedPayload, contact_name: undefined, contact_email: undefined, contact_phone: "512-555-0998" });
    assert.equal((await pool.query("SELECT phone FROM contacts WHERE id=$1", [ann.id])).rows[0].phone, "USER PHONE");
    assert.equal((await pool.query("SELECT phone FROM accounts WHERE id=$1", [accountId])).rows[0].phone, "USER MAIN");
    lead = await leadRow(claimed.body.lead_id);
    assert.equal(lead.email, "user@edited.invalid");
    assert.equal(lead.first_name, "Edited");
    assert.equal(lead.phone, "USER LEAD");
    assert.equal((await notes(accountId)).length, 4);
    // Unclaimed lead edited by a user keeps its name even when Radar later sends one.
    await pool.query("UPDATE leads SET first_name='Typed', last_name='Name', state='CA' WHERE id=$1", [first.body.lead_id]);
    await post({ ...unclaimed, contact_name: "Other Person", state: "NY" });
    lead = await leadRow(first.body.lead_id);
    assert.equal(lead.first_name, "Typed");
    assert.equal(lead.state, "CA");

    // Assigned lead with no stored link: the same-org Account matching its
    // website domain is used; nothing new is created besides the contact.
    const fallbackAccount = randomUUID();
    await pool.query("INSERT INTO accounts (id,org_id,name,website) VALUES ($1,$2,'Fallback Clinic','https://www.fallback.invalid/')", [fallbackAccount, orgId]);
    const fallbackPayload = { ...base, external_id: `enrich-${randomUUID()}`, company_name: "Fallback Clinic PLLC",
      website: "http://www.fallback.invalid/", contact_email: "hello@fallback.invalid", contact_phone: "+12105550123" };
    const fb = await post(fallbackPayload);
    await pool.query("UPDATE leads SET status='working', assigned_to_user_id=$2 WHERE id=$1", [fb.body.lead_id, repId]);
    const accountsBefore = Number((await pool.query("SELECT count(*) FROM accounts WHERE org_id=$1", [orgId])).rows[0].count);
    await post(fallbackPayload);
    const fbContacts = await contactRows(fallbackAccount);
    assert.equal(fbContacts.length, 1);
    assert.equal(fbContacts[0].metadata.contactKind, "general_office");
    assert.equal(fbContacts[0].email, "hello@fallback.invalid");
    assert.equal(fbContacts[0].phone, "+12105550123");
    assert.equal(Number((await pool.query("SELECT count(*) FROM accounts WHERE org_id=$1", [orgId])).rows[0].count), accountsBefore);
    await post(fallbackPayload);
    assert.equal((await contactRows(fallbackAccount)).length, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await pool.query("DELETE FROM organizations WHERE id=$1", [orgId]);
    await pool.query("DELETE FROM users WHERE id=$1", [repId]);
    if (originalKey === undefined) delete process.env.INBOUND_LEADS_API_KEY; else process.env.INBOUND_LEADS_API_KEY = originalKey;
    if (originalOrg === undefined) delete process.env.INBOUND_LEADS_ORG_ID; else process.env.INBOUND_LEADS_ORG_ID = originalOrg;
  }
});
