import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import type { LeadQueueResult } from "@workspace/api-zod";

type Outcome = {
  outcome: string; lead_id: string | null; reason: string | null;
  visible_in_queue: boolean; lead_status: string | null; score: number | null; status: string;
};

test("A Lead Radar lead sent to intake appears in the shared Lead Queue, with a provable outcome", {
  skip: process.env.RUN_INBOUND_INTEGRATION !== "1",
}, async () => {
  assert.equal(process.env.NODE_ENV, "test");
  const { pool } = await import("@workspace/db");
  const { ensureInboundLeadSchema } = await import("../lib/inboundLeadSchema");
  const { ensureWindowSessionSchema } = await import("../lib/windowSessionSchema");
  const { createWindowSession } = await import("../services/windowSessions");
  await ensureInboundLeadSchema();
  await ensureWindowSessionSchema();
  const org = randomUUID(), owner = randomUUID(), rep = randomUUID();
  const key = randomBytes(32).toString("hex");
  const originalKey = process.env.INBOUND_LEADS_API_KEY, originalOrg = process.env.INBOUND_LEADS_ORG_ID;
  process.env.INBOUND_LEADS_API_KEY = key;
  process.env.INBOUND_LEADS_ORG_ID = org;
  const { default: app } = await import("../app");
  const server = createServer(app);
  try {
    await pool.query("INSERT INTO organizations (id,name,slug,plan,enabled_features) VALUES ($1,'Radar queue test',$2,'professional',ARRAY['crm','sales'])",
      [org, `radar-queue-${org}`]);
    const tokens: Record<string, string> = {};
    for (const [id, role] of [[owner, "owner"], [rep, "user"]] as const) {
      await pool.query("INSERT INTO users (id,clerk_id,email,full_name) VALUES ($1,$2,$3,$4)", [id, `rq:${id}`, `${id}@synthetic.invalid`, `RQ ${role}`]);
      await pool.query("INSERT INTO org_users (org_id,user_id,role) VALUES ($1,$2,$3)", [org, id, role]);
      tokens[role] = (await createWindowSession(id)).token;
    }
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const send = async (payload: object) => {
      const r = await fetch(`${base}/api/v1/inbound/leads`, {
        method: "POST", headers: { "X-API-Key": key, "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
      return { http: r.status, body: await r.json() as Outcome };
    };
    const queue = async (as: "owner" | "user" = "user") => {
      const r = await fetch(`${base}/api/orgs/${org}/lead-queue`, { headers: { "x-aegis-window-session": tokens[as] } });
      assert.equal(r.status, 200);
      return await r.json() as LeadQueueResult;
    };
    const act = (id: string, body: object) => fetch(`${base}/api/orgs/${org}/lead-queue/${id}/actions`, {
      method: "POST", headers: { "x-aegis-window-session": tokens.user, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const sample = {
      external_id: `radar-${randomUUID()}`, lead_type: "cyber", company_name: "Sample Radar Clinic",
      website: "https://sample-radar.invalid", city: "Austin", state: "TX",
      source: "synthetic_test", signal_summary: "Synthetic breach signal.",
      lead_score: 87, score_reasons: ["Recent breach disclosure", "No security vendor listed"],
      audit_url: "https://radar.synthetic.invalid/audits/1", detected_at: "2026-12-01T12:00:00Z",
    };

    // New lead: queued, visible to a regular member, 0-100 score and reasons intact, no Account created.
    let res = await send(sample);
    assert.equal(res.http, 201);
    assert.equal(res.body.outcome, "queued");
    assert.equal(res.body.visible_in_queue, true);
    assert.equal(res.body.score, 87);
    const leadId = res.body.lead_id!;
    let item = (await queue()).items.find((i) => i.id === leadId);
    assert.ok(item, "sample lead must appear in the Lead Queue");
    assert.equal(item.score, 87);
    assert.deepEqual(item.radar.score_reasons, sample.score_reasons);
    assert.equal(item.radar.audit_url, sample.audit_url);
    assert.equal(Number((await pool.query("SELECT count(*) FROM accounts WHERE org_id=$1", [org])).rows[0].count), 0);

    // Re-send while queued.
    res = await send(sample);
    assert.deepEqual([res.http, res.body.outcome, res.body.lead_id], [200, "already_queued", leadId]);

    // Legacy 1-10 score still works and ranks on the same scale.
    res = await send({ ...sample, external_id: `radar-${randomUUID()}`, company_name: "Legacy Cyber Co",
      website: undefined, lead_score: undefined, score_reasons: undefined, audit_url: undefined, score: 7 });
    assert.deepEqual([res.http, res.body.outcome, res.body.score], [201, "queued", 70]);
    assert.equal((await queue()).items.find((i) => i.id === res.body.lead_id)?.score, 70);
    // Neither score: rejected with a reason.
    res = await send({ ...sample, external_id: `radar-${randomUUID()}`, lead_score: undefined });
    assert.deepEqual([res.http, res.body.outcome, res.body.reason], [400, "rejected", "validation_failed"]);

    // Claimed: never re-queued by a re-send.
    assert.equal((await act(leadId, { action: "claim" })).status, 200);
    await pool.query("UPDATE leads SET title='Rep edit' WHERE id=$1", [leadId]);
    res = await send(sample);
    assert.deepEqual([res.http, res.body.outcome, res.body.visible_in_queue], [200, "already_claimed", false]);
    assert.equal((await pool.query("SELECT assigned_to_user_id FROM leads WHERE id=$1", [leadId])).rows[0].assigned_to_user_id, rep);

    // Deleted in Horizon: an old signal is rejected (nothing changes); a newer signal re-qualifies it.
    await pool.query("UPDATE leads SET is_active=false WHERE id=$1", [leadId]);
    await pool.query("INSERT INTO audit_events (org_id,entity_type,entity_id,action,actor_user_id) VALUES ($1,'lead',$2,'lead.deleted',$3)", [org, leadId, owner]);
    res = await send(sample);
    assert.equal(res.http, 409);
    assert.equal(res.body.outcome, "rejected");
    assert.match(res.body.reason!, /^deleted_in_horizon/);
    assert.equal((await pool.query("SELECT is_active FROM leads WHERE id=$1", [leadId])).rows[0].is_active, false);
    res = await send({ ...sample, detected_at: new Date(Date.now() + 1000).toISOString() });
    assert.deepEqual([res.http, res.body.outcome, res.body.reason, res.body.lead_id, res.body.visible_in_queue],
      [200, "queued", "requalified_after_deleted", leadId, true]);
    const row = (await pool.query("SELECT * FROM leads WHERE id=$1", [leadId])).rows[0];
    assert.equal(row.title, "Rep edit");
    assert.equal(row.assigned_to_user_id, null);
    assert.equal(row.metadata.leadRadar.external_id, sample.external_id);
    assert.ok((await queue()).items.some((i) => i.id === leadId));

    // Dismissed: same rule.
    assert.equal((await act(leadId, { action: "dismiss", reason: "not a fit" })).status, 200);
    res = await send(sample);
    assert.deepEqual([res.http, res.body.outcome], [409, "rejected"]);
    assert.match(res.body.reason!, /^dismissed_in_horizon/);
    res = await send({ ...sample, detected_at: new Date(Date.now() + 5000).toISOString() });
    assert.deepEqual([res.body.outcome, res.body.reason], ["queued", "requalified_after_dismissed"]);
    item = (await queue("owner")).items.find((i) => i.id === leadId);
    assert.ok(item && item.dismissReason === null);
    assert.equal(Number((await pool.query("SELECT count(*) FROM leads WHERE org_id=$1 AND metadata->'leadRadar'->>'external_id'=$2", [org, sample.external_id])).rows[0].count), 1);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [[owner, rep]]);
    if (originalKey === undefined) delete process.env.INBOUND_LEADS_API_KEY; else process.env.INBOUND_LEADS_API_KEY = originalKey;
    if (originalOrg === undefined) delete process.env.INBOUND_LEADS_ORG_ID; else process.env.INBOUND_LEADS_ORG_ID = originalOrg;
  }
});
