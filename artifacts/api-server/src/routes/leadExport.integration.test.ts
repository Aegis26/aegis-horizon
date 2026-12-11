import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { csvCell } from "../services/leadExport";

/** Minimal RFC 4180 parser for asserting on exported files. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cell = ""; let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\r" && src[i + 1] === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; i++; }
    else cell += c;
  }
  return rows;
}

test("CSV cells are quoted and guarded against formula injection", () => {
  assert.equal(csvCell('He said "hi", then left'), '"He said ""hi"", then left"');
  assert.equal(csvCell("=HYPERLINK(1)"), "'=HYPERLINK(1)");
  assert.equal(csvCell("-2+3"), "'-2+3");
  assert.equal(csvCell("+1 (512) 555-0100"), "+1 (512) 555-0100");
  assert.equal(csvCell(null), "");
});

test("Leads and Lead Queue CSV exports respect org scope, row visibility and filters, and are logged", {
  skip: process.env.RUN_INBOUND_INTEGRATION !== "1",
}, async () => {
  assert.equal(process.env.NODE_ENV, "test");
  const { pool } = await import("@workspace/db");
  const { ensureWindowSessionSchema } = await import("../lib/windowSessionSchema");
  const { createWindowSession } = await import("../services/windowSessions");
  await ensureWindowSessionSchema();
  const org = randomUUID(), otherOrg = randomUUID();
  const owner = randomUUID(), rep = randomUUID(), rep2 = randomUUID(), viewer = randomUUID();
  const { default: app } = await import("../app");
  const server = createServer(app);
  try {
    for (const [id, slug] of [[org, "export"], [otherOrg, "export-other"]]) {
      await pool.query("INSERT INTO organizations (id,name,slug,plan,enabled_features) VALUES ($1,'Export test',$2,'professional',ARRAY['crm','sales'])",
        [id, `${slug}-${id}`]);
    }
    const tokens: Record<string, string> = {};
    for (const [id, role, name] of [[owner, "owner", "Olive Owner"], [rep, "user", "Rita Rep"], [rep2, "user", "Sam Second"], [viewer, "viewer", "Vic Viewer"]] as const) {
      await pool.query("INSERT INTO users (id,clerk_id,email,full_name) VALUES ($1,$2,$3,$4)", [id, `lx:${id}`, `${id}@synthetic.invalid`, name]);
      await pool.query("INSERT INTO org_users (org_id,user_id,role) VALUES ($1,$2,$3)", [org, id, role]);
      tokens[role === "user" && id === rep2 ? "user2" : role] = (await createWindowSession(id)).token;
    }
    const radar = (company: string, extra: object = {}) => ({
      external_id: `x-${randomUUID()}`, lead_type: "cyber", company_name: company, source: "synthetic_feed",
      signal_summary: `Signal for ${company}, "quoted"`, suggested_offer: "Security review",
      talking_points: ["First point", "Second point"], website: `https://${company.toLowerCase().replace(/\W+/g, "")}.invalid`,
      city: "Austin", state: "TX", lead_score: 80, detected_at: "2026-12-01T00:00:00Z", ...extra,
    });
    const insert = async (o: { org?: string; company: string; status: string; assigned?: string | null; radar?: object; queued?: boolean; email?: string }) => {
      const r = await pool.query(
        `INSERT INTO leads (org_id,first_name,last_name,company,email,source,status,score,assigned_to_user_id,metadata)
         VALUES ($1,$2,'Person',$3,$4,$5,$6,10,$7,$8) RETURNING id`,
        [o.org ?? org, o.company.split(" ")[0], o.company, o.email ?? null, o.radar ? "Lead Radar" : "Website", o.status, o.assigned ?? null,
          { ...(o.radar ? { leadRadar: o.radar } : {}), ...(o.queued ? { leadQueue: { queuedAt: new Date().toISOString() } } : {}) }]);
      return r.rows[0].id as string;
    };
    const repLead = await insert({ company: "Rep Radar Co", status: "working", assigned: rep, radar: radar("Rep Radar Co"), queued: true, email: "rita.lead@synthetic.invalid" });
    const repPlain = await insert({ company: "Rep Plain Co", status: "new", assigned: rep });
    const rep2Lead = await insert({ company: "Second Rep Co", status: "working", assigned: rep2, radar: radar("Second Rep Co") });
    const unassigned = await insert({ company: "Unassigned Co", status: "new" });
    const queuedHigh = await insert({ company: "Queue High Co", status: "queued", radar: radar("Queue High Co", { lead_score: 90 }), queued: true });
    const queuedLow = await insert({ company: "Queue Low Co", status: "queued", radar: radar("Queue Low Co", { lead_score: 30, lead_type: "web_dev" }), queued: true });
    const foreign = await insert({ org: otherOrg, company: "Foreign Co", status: "queued", radar: radar("Foreign Co"), queued: true });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const exportCsv = async (path: string, as: string, orgId = org) => {
      const r = await fetch(`${base}/api/orgs/${orgId}/${path}`, { headers: { "x-aegis-window-session": tokens[as] } });
      return { status: r.status, type: r.headers.get("content-type"), rows: r.status === 200 ? parseCsv(await r.text()) : [] };
    };
    const companies = (rows: string[][]) => rows.slice(1).map((r) => r[0]).sort();

    // Leads page: owner sees all org leads (never queued/dismissed, never another org).
    let res = await exportCsv("leads/export", "owner");
    assert.equal(res.status, 200);
    assert.match(res.type ?? "", /^text\/csv/);
    assert.deepEqual(res.rows[0], ["Company name", "Contact name", "Contact email", "Contact phone", "Website", "City", "State",
      "Lead type", "Score", "Source", "Signal summary", "Suggested offer", "Talking points", "Assigned to", "Status", "Created date"]);
    assert.deepEqual(companies(res.rows), ["Rep Plain Co", "Rep Radar Co", "Second Rep Co", "Unassigned Co"]);

    // A regular user exports only what they can see: their own rows.
    res = await exportCsv("leads/export", "user");
    assert.deepEqual(companies(res.rows), ["Rep Plain Co", "Rep Radar Co"]);
    const row = res.rows.find((r) => r[0] === "Rep Radar Co")!;
    assert.equal(row[2], "rita.lead@synthetic.invalid");
    assert.equal(row[4], "https://repradarco.invalid");
    assert.deepEqual([row[5], row[6], row[7], row[8]], ["Austin", "TX", "cyber", "80"]);
    assert.equal(row[9], "Lead Radar (synthetic_feed)");
    assert.equal(row[10], 'Signal for Rep Radar Co, "quoted"');
    assert.equal(row[12], "First point | Second point");
    assert.deepEqual([row[13], row[14]], ["Rita Rep", "working"]);
    assert.match(row[15], /^\d{4}-\d{2}-\d{2}$/);

    // Filters match the page: Radar only, type, minimum score.
    res = await exportCsv("leads/export?radarOnly=true", "owner");
    assert.deepEqual(companies(res.rows), ["Rep Radar Co", "Second Rep Co"]);
    res = await exportCsv("leads/export?leadType=web_dev", "owner");
    assert.deepEqual(companies(res.rows), []);
    res = await exportCsv("leads/export?minScore=90", "owner");
    assert.deepEqual(companies(res.rows), []);
    assert.equal((await exportCsv("leads/export?minScore=500", "owner")).status, 400);

    // Lead Queue: shared queued list for every member, filtered and sorted like the page.
    res = await exportCsv("lead-queue/export", "user");
    assert.deepEqual(res.rows.slice(1).map((r) => r[0]), ["Queue High Co", "Queue Low Co"]);
    res = await exportCsv("lead-queue/export?minScore=50", "viewer");
    assert.deepEqual(res.rows.slice(1).map((r) => [r[0], r[8], r[14]]), [["Queue High Co", "90", "queued"]]);
    res = await exportCsv("lead-queue/export?leadType=web_dev", "user");
    assert.deepEqual(res.rows.slice(1).map((r) => r[0]), ["Queue Low Co"]);
    // Assigned view is management-only, as on the page.
    assert.equal((await exportCsv("lead-queue/export?status=assigned", "user")).status, 403);
    res = await exportCsv("lead-queue/export?status=assigned", "owner");
    assert.deepEqual(res.rows.slice(1).map((r) => r[0]), ["Rep Radar Co"]);
    // Another organization's export is refused.
    assert.equal((await exportCsv("lead-queue/export", "owner", otherOrg)).status, 403);
    assert.equal((await exportCsv("leads/export", "owner", otherOrg)).status, 403);

    // Every successful export is logged as an activity with who, view, filters and row count.
    const events = (await pool.query(
      "SELECT actor_user_id, metadata FROM audit_events WHERE org_id=$1 AND action='lead.export' ORDER BY created_at", [org])).rows;
    assert.equal(events.length, 9);
    assert.deepEqual([events[1].actor_user_id, events[1].metadata.view, events[1].metadata.rowCount], [rep, "leads", 2]);
    const viewerEvent = events.find((e) => e.actor_user_id === viewer)!;
    assert.deepEqual([viewerEvent.metadata.view, viewerEvent.metadata.filters.minScore, viewerEvent.metadata.rowCount], ["lead_queue", 50, 1]);
    assert.equal(Number((await pool.query("SELECT count(*) FROM audit_events WHERE org_id=$1 AND action='lead.export'", [otherOrg])).rows[0].count), 0);
    void [repLead, repPlain, rep2Lead, unassigned, queuedHigh, queuedLow, foreign];
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.query("DELETE FROM organizations WHERE id=ANY($1::uuid[])", [[org, otherOrg]]);
    await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [[owner, rep, rep2, viewer]]);
  }
});
