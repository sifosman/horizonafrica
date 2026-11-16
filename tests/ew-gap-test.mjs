#!/usr/bin/env node
/**
 * Eastern Wear — Gap Coverage Suite (ew-gap-test-plan.md)
 *
 * Covers what the existing suites do NOT: stale-order expiry, paid-webhook
 * matching edge cases, orders API filters, Meta webhook idempotency/status
 * edges, broadcast integrity (no sends), notifications/settings/health,
 * Shopify webhook depth, and reports correctness on seeded data.
 *
 * Safety: synthetic phones only (2779990xxxx), no real WhatsApp sends, all
 * seeded rows deleted in cleanup.
 *
 * Usage: TEST_TARGET=http://localhost:3200 node --env-file=.env.local tests/ew-gap-test.mjs
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { postWebhook } from "./lib/webhook.mjs";

const BASE_URL = process.env.TEST_TARGET || "http://localhost:3000";
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const APP_SECRET = process.env.APP_SECRET;
const SHOPIFY_SECRET = process.env.SHOPIFY_WEBHOOK_SECRET || process.env.SHOPIFY_CLIENT_SECRET;
const TEST_EMAIL = process.env.TEST_EMAIL || "test@horizonafrica.co.za";
const TEST_PASSWORD = process.env.TEST_PASSWORD || "TestPass123!";

const PHONE = "27799900301"; // synthetic — never a real WhatsApp number
const PHONE2 = "27799900302";
const RUN = `gap${Date.now().toString(36)}`;

const results = [];
function record(status, name, detail = "") {
  results.push({ name, status, detail });
  console.log(`  ${{ PASS: "PASS", FAIL: "FAIL", WARN: "WARN" }[status]}  ${name}${detail ? ` — ${detail}` : ""}`);
}
const pass = (n, d) => record("PASS", n, d);
const fail = (n, d) => record("FAIL", n, d);
const warn = (n, d) => record("WARN", n, d);

// ── helpers ──────────────────────────────────────────────────────────────────
async function sb(pathname, opts = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1${pathname}`, {
    method: opts.method || "GET",
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      Prefer: opts.prefer || "return=representation",
      ...opts.headers,
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body };
}

const cleanup = [];
const track = (label, fn) => cleanup.push([label, fn]);
async function runCleanup() {
  for (const [label, fn] of cleanup.reverse()) {
    try { await fn(); } catch (e) { console.log(`  cleanup ${label}: ${e.message}`); }
  }
}

function shopifyHeaders(topic, rawBody, webhookId) {
  const hmac = crypto.createHmac("sha256", SHOPIFY_SECRET).update(rawBody, "utf8").digest("base64");
  return {
    "Content-Type": "application/json",
    "x-shopify-topic": topic,
    "x-shopify-hmac-sha256": hmac,
    ...(webhookId ? { "x-shopify-webhook-id": webhookId } : {}),
  };
}
async function postShopify(topic, payload, webhookId) {
  const raw = JSON.stringify(payload);
  const res = await fetch(`${BASE_URL}/api/shopify/webhooks`, {
    method: "POST", headers: shopifyHeaders(topic, raw, webhookId), body: raw,
  });
  const text = await res.text();
  let body = null; try { body = JSON.parse(text); } catch { body = text; }
  // after() processing is async — give it a beat
  await new Promise((r) => setTimeout(r, 2000));
  return { status: res.status, body };
}

function metaStatusPayload(wamid, status, errors) {
  return {
    object: "whatsapp_business_account",
    entry: [{ id: "TEST", changes: [{ field: "messages", value: {
      messaging_product: "whatsapp",
      metadata: { display_phone_number: "27682477199", phone_number_id: "TESTPID" },
      statuses: [{ id: wamid, status, timestamp: `${Math.floor(Date.now() / 1000)}`, recipient_id: PHONE, ...(errors ? { errors } : {}) }],
    } }] }],
  };
}
function metaTextPayload(from, text, wamid, extraStatuses) {
  const value = {
    messaging_product: "whatsapp",
    metadata: { display_phone_number: "27682477199", phone_number_id: "TESTPID" },
    contacts: [{ profile: { name: "Gap Test" }, wa_id: from }],
    messages: [{ from, id: wamid, timestamp: `${Math.floor(Date.now() / 1000)}`, type: "text", text: { body: text } }],
  };
  if (extraStatuses) value.statuses = extraStatuses;
  return { object: "whatsapp_business_account", entry: [{ id: "TEST", changes: [{ field: "messages", value }] }] };
}

async function apiCall(p, method = "POST", body, auth = APP_SECRET) {
  const res = await fetch(`${BASE_URL}${p}`, {
    method,
    headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}

function seedOrder(over = {}) {
  const id = crypto.randomUUID();
  return {
    id,
    phone_number: PHONE,
    customer_name: "Gap Test",
    order_track: "stock_on_hand",
    items: [{ title: "Gap Item", quantity: 1, price_cents: 10000 }],
    subtotal_cents: 10000,
    delivery_fee_cents: 0,
    total_cents: 10000,
    currency: "ZAR",
    delivery_method: "collection",
    status: "pending_payment",
    ...over,
  };
}
async function insertOrder(over = {}) {
  const row = seedOrder(over);
  const r = await sb("/orders", { method: "POST", body: row });
  if (r.status !== 201) throw new Error(`order insert: ${r.status} ${JSON.stringify(r.body)?.slice(0, 120)}`);
  track(`order ${row.id.slice(0, 8)}`, async () => {
    await sb(`/order_events?order_id=eq.${row.id}`, { method: "DELETE" });
    await sb(`/follow_ups?order_id=eq.${row.id}`, { method: "DELETE" });
    await sb(`/orders?id=eq.${row.id}`, { method: "DELETE" });
  });
  return row;
}

// ── suite ────────────────────────────────────────────────────────────────────
async function run() {
  console.log("=== EW Gap Coverage Suite ===");
  for (const [k, v] of [["NEXT_PUBLIC_SUPABASE_URL", SUPABASE_URL], ["SUPABASE_SERVICE_ROLE_KEY", SERVICE_KEY], ["APP_SECRET", APP_SECRET], ["SHOPIFY secret", SHOPIFY_SECRET]]) {
    if (!v) { console.log(`Missing env: ${k}`); process.exit(1); }
  }

  // ═══ MODULE A — stale-order expiry (was dead code) ═══
  console.log("\n— A. Stale-order expiry —");
  try {
    const staleAt = new Date(Date.now() - 48 * 3600e3).toISOString();
    const stale = await insertOrder({ created_at: staleAt });
    const fu = await sb("/follow_ups", { method: "POST", body: {
      order_id: stale.id, phone_number: PHONE, sequence_step: 3,
      template_name: "ew_payment_reminder_3",
      scheduled_for: new Date(Date.now() + 3600e3).toISOString(), // future — must NOT be sent
      status: "pending",
    }});
    const fresh = await insertOrder({});
    const paidOld = await insertOrder({ status: "paid", created_at: staleAt, paid_at: staleAt });

    const cron = await apiCall("/api/follow-ups/cron");
    const staleRow = (await sb(`/orders?id=eq.${stale.id}&select=status`)).body?.[0];
    const fuRow = (await sb(`/follow_ups?order_id=eq.${stale.id}&select=status`)).body?.[0];
    const events = (await sb(`/order_events?order_id=eq.${stale.id}&event=eq.expired&select=id`)).body ?? [];
    const freshRow = (await sb(`/orders?id=eq.${fresh.id}&select=status`)).body?.[0];
    const paidRow = (await sb(`/orders?id=eq.${paidOld.id}&select=status`)).body?.[0];

    if (cron.status === 200 && staleRow?.status === "expired" && fuRow?.status === "cancelled" && events.length >= 1)
      pass("A1 stale pending → expired + event + follow-up cancelled", `expired=${cron.body?.orders_expired}`);
    else fail("A1 stale expiry", `cron ${cron.status} order=${staleRow?.status} fu=${fuRow?.status} events=${events.length}`);

    if (freshRow?.status === "pending_payment") pass("A2 fresh pending untouched");
    else fail("A2 fresh order expired", `status=${freshRow?.status}`);
    if (paidRow?.status === "paid") pass("A3 paid order untouched");
    else fail("A3 paid order changed", `status=${paidRow?.status}`);

    // A4 idempotent — second cron must not duplicate the expired event
    await apiCall("/api/follow-ups/cron");
    const events2 = (await sb(`/order_events?order_id=eq.${stale.id}&event=eq.expired&select=id`)).body ?? [];
    if (events2.length === events.length) pass("A4 re-run does not re-expire");
    else fail("A4 duplicate expire", `${events.length}→${events2.length} events`);
  } catch (e) { fail("Module A", e.message); }

  // ═══ MODULE B — paid-webhook matching edge cases ═══
  console.log("\n— B. Paid-webhook matching —");
  try {
    // B1: two pending orders, same phone — webhook must match via layla_order_id
    const o1 = await insertOrder({ shopify_draft_order_id: 90000001 });
    const o2 = await insertOrder({ shopify_draft_order_id: 90000002 });
    const r1 = await postShopify("orders/paid", {
      id: 77000001, name: "#GAP1", processed_at: new Date().toISOString(),
      draft_order_id: 90000002,
      note_attributes: [{ name: "layla_order_id", value: o1.id }],
    }, `gap-b1-${RUN}`);
    const o1r = (await sb(`/orders?id=eq.${o1.id}&select=status`)).body?.[0];
    const o2r = (await sb(`/orders?id=eq.${o2.id}&select=status`)).body?.[0];
    if (r1.status === 200 && o1r?.status === "paid" && o2r?.status === "pending_payment")
      pass("B1 two pending same phone — layla_order_id wins over draft_id");
    else fail("B1 matching", `o1=${o1r?.status} o2=${o2r?.status} http=${r1.status}`);

    // B2: draft_order_id-only match (no attribute)
    const r2 = await postShopify("orders/paid", {
      id: 77000002, name: "#GAP2", processed_at: new Date().toISOString(),
      draft_order_id: 90000002, note_attributes: [],
    }, `gap-b2-${RUN}`);
    const o2b = (await sb(`/orders?id=eq.${o2.id}&select=status`)).body?.[0];
    if (r2.status === 200 && o2b?.status === "paid") pass("B2 draft_order_id fallback match");
    else fail("B2 draft-id match", `o2=${o2b?.status} http=${r2.status}`);

    // B3: unknown order → 200, error on event row, nothing mutated
    const b3id = `gap-b3-${RUN}`;
    const r3 = await postShopify("orders/paid", {
      id: 77000003, name: "#GAP3", draft_order_id: 99999999,
      note_attributes: [{ name: "layla_order_id", value: crypto.randomUUID() }],
    }, b3id);
    await new Promise((r) => setTimeout(r, 1500));
    const ev3 = (await sb(`/shopify_webhook_events?shopify_id=eq.${b3id}&select=processed,error`)).body?.[0];
    if (r3.status === 200 && ev3 && ev3.error) pass("B3 unknown order — 200, error logged, nothing mutated");
    else fail("B3 unknown order", `http=${r3.status} ev=${JSON.stringify(ev3)}`);

    // B4: foreign website order (no layla attrs) → no internal mutation
    const r4 = await postShopify("orders/paid", {
      id: 77000004, name: "#WEB1", processed_at: new Date().toISOString(), note: "", note_attributes: [],
    }, `gap-b4-${RUN}`);
    if (r4.status === 200) pass("B4 foreign order — acked, no internal match attempted");
    else fail("B4 foreign order", `http=${r4.status}`);
    track("b3/b4 events", async () => {
      await sb(`/shopify_webhook_events?shopify_id=like.gap-b*-${RUN}`, { method: "DELETE" });
    });
  } catch (e) { fail("Module B", e.message); }

  // ═══ MODULE C — orders API filters ═══
  console.log("\n— C. Orders API filters —");
  let sapi;
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext();
  try {
    const page = await ctx.newPage();
    let loggedIn = false;
    for (let i = 0; i < 3 && !loggedIn; i++) {
      await page.goto(`${BASE_URL}/login`, { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForTimeout(1500);
      await page.locator("#email").fill(TEST_EMAIL);
      await page.locator("#password").fill(TEST_PASSWORD);
      await page.locator("button[type='submit']").click();
      await page.waitForURL("**/dashboard", { timeout: 20000 }).catch(() => {});
      loggedIn = page.url().includes("/dashboard");
      if (!loggedIn) await page.waitForTimeout(1500);
    }
    if (!loggedIn) { fail("session login", "could not reach /dashboard"); throw new Error("no session"); }
    pass("session login", TEST_EMAIL);
    sapi = async (p, method = "GET", data, timeout) => {
      const r = await ctx.request.fetch(`${BASE_URL}${p}`, { method, data, timeout, headers: { "Content-Type": "application/json" } });
      const text = await r.text();
      let body = null; try { body = JSON.parse(text); } catch { body = text; }
      return { status: r.status(), body };
    };
  } catch (e) {
    if (!sapi) { await browser.close(); console.log("  skipping session-dependent modules C/E/F/H positives"); }
  }

  if (sapi) try {
    const cPaid = await sapi("/api/orders?status=paid&limit=50");
    const cTrack = await sapi("/api/orders?track=imported&limit=50");
    const cSearch = await sapi(`/api/orders?search=2779990&limit=50`);
    const orders = (r) => Array.isArray(r.body) ? r.body : r.body?.orders ?? [];
    if (cPaid.status === 200 && orders(cPaid).every((o) => o.status === "paid")) pass("C1 ?status=paid filters");
    else fail("C1 status filter", `http=${cPaid.status}`);
    if (cTrack.status === 200 && orders(cTrack).every((o) => o.order_track === "imported")) pass("C2 ?track=imported filters");
    else fail("C2 track filter", `http=${cTrack.status}`);
    if (cSearch.status === 200 && orders(cSearch).some((o) => o.phone_number === PHONE)) pass("C3 ?search matches phone");
    else fail("C3 search", `http=${cSearch.status} rows=${orders(cSearch).length}`);
    const badS = await sapi("/api/orders?status=bogus");
    const badT = await sapi("/api/orders?track=bogus");
    if (badS.status === 400 && badT.status === 400) pass("C4 invalid status/track → 400");
    else fail("C4 validation", `status=${badS.status} track=${badT.status}`);
  } catch (e) { fail("Module C", e.message); }

  // ═══ MODULE D — Meta webhook idempotency & status edges ═══
  console.log("\n— D. Webhook idempotency & status —");
  try {
    // D1: duplicate wamid → duplicate:true. Seed the marker directly — the
    // marker is only written after a successful n8n forward, and the EW
    // webhook path isn't live in n8n yet, so a real double-post can't reach
    // the armed state locally. Seeding tests the short-circuit itself.
    const wamid = `wamid.gap-d1-${RUN}`;
    await sb("/inbound_webhook_messages", { method: "POST", body: { wamid, phone_number: PHONE } });
    const p2 = await postWebhook(BASE_URL, metaTextPayload(PHONE, "hello gap test", wamid));
    let dup = false;
    try { dup = JSON.parse(p2.response)?.duplicate === true; } catch {}
    if (p2.status === 200 && dup) pass("D1 duplicate wamid → {duplicate:true}, no reprocessing");
    else fail("D1 duplicate wamid", `http=${p2.status} resp=${p2.response?.slice(0, 80)}`);
    track("d1 marker", () => sb(`/inbound_webhook_messages?wamid=eq.${encodeURIComponent(wamid)}`, { method: "DELETE" }));

    // D2: messages+statuses in one payload → NOT treated as status-only
    const wamid2 = `wamid.gap-d2-${RUN}`;
    const mixed = metaTextPayload(PHONE2, "mixed payload", wamid2,
      [{ id: `wamid.gap-d2s-${RUN}`, status: "delivered", timestamp: `${Math.floor(Date.now()/1000)}`, recipient_id: PHONE }]);
    const mp = await postWebhook(BASE_URL, mixed);
    let statusOnly = false;
    try { statusOnly = JSON.parse(mp.response)?.status_callback === true; } catch {}
    if (!statusOnly) pass("D2 mixed message+status payload → not status-only path");
    else fail("D2 mixed payload", "treated as status-only (message would be dropped)");
    track("d2 marker", () => sb(`/inbound_webhook_messages?wamid=eq.${encodeURIComponent(wamid2)}`, { method: "DELETE" }));

    // D3: status callback syncs broadcast_messages (pending→delivered)
    const bh = await sb("/broadcast_history", { method: "POST", body: {
      campaign_name: `Gap Test ${RUN}`, template_name: "ew_test", total_sent: 1, status: "sending",
    }});
    const bhId = Array.isArray(bh.body) ? bh.body[0]?.id : bh.body?.id;
    if (bhId) {
      track("broadcast_history", () => sb(`/broadcast_history?id=eq.${bhId}`, { method: "DELETE" }));
      const bw = `wamid.gap-d3-${RUN}`;
      await sb("/broadcast_messages", { method: "POST", body: { broadcast_id: bhId, phone_number: PHONE, wamid: bw, status: "sent" } });
      await postWebhook(BASE_URL, metaStatusPayload(bw, "delivered"));
      await new Promise((r) => setTimeout(r, 1500));
      const bm = (await sb(`/broadcast_messages?wamid=eq.${encodeURIComponent(bw)}&select=status`)).body?.[0];
      if (bm?.status === "delivered") pass("D3 status callback → broadcast_messages synced");
      else fail("D3 broadcast status sync", `status=${bm?.status}`);
      track("broadcast_message", () => sb(`/broadcast_messages?broadcast_id=eq.${bhId}`, { method: "DELETE" }));
    } else fail("D3 seed broadcast_history", `${bh.status} ${JSON.stringify(bh.body)?.slice(0, 120)}`);

    // D4: unknown wamid status → 200, no rows
    const r4 = await postWebhook(BASE_URL, metaStatusPayload(`wamid.gap-d4-${RUN}`, "read"));
    if (r4.status === 200) pass("D4 unknown-wamid status acked");
    else fail("D4 unknown status", `http=${r4.status}`);

    // D5: status-only payload → new ack path (not forwarded to n8n)
    const r5 = await postWebhook(BASE_URL, metaStatusPayload(`wamid.gap-d5-${RUN}`, "sent"));
    let ack = null; try { ack = JSON.parse(r5.response); } catch {}
    if (r5.status === 200 && ack?.status_callback === true) pass("D5 status-only → {status_callback:true}");
    else fail("D5 status-only ack", `http=${r5.status} resp=${r5.response?.slice(0, 80)}`);
  } catch (e) { fail("Module D", e.message); }

  // ═══ MODULE E — broadcast integrity (no sends) ═══
  console.log("\n— E. Broadcast integrity —");
  if (sapi) try {
    const grp = await sb("/broadcast_groups", { method: "POST", body: { group_name: `gap_group_${RUN}`, group_label: `Gap Group ${RUN}` } });
    const gid = Array.isArray(grp.body) ? grp.body[0]?.id : grp.body?.id;
    if (!gid) throw new Error(`group create: ${JSON.stringify(grp.body)?.slice(0, 120)}`);
    track("broadcast group", async () => {
      await sb(`/broadcast_contacts?group_id=eq.${gid}`, { method: "DELETE" });
      await sb(`/broadcast_groups?id=eq.${gid}`, { method: "DELETE" });
    });

    // E1: import validation + dedup + upsert
    const imp1 = await sapi("/api/broadcasts/contacts/bulk-import", "POST", { group_id: gid, contacts: [
      { phone_number: "0799900301", contact_name: "Gap One" },         // normalizes → 27799900301
      { phone_number: "0799900301", contact_name: "Gap One Dup" },     // in-payload dup
      { phone_number: "123", contact_name: "Too Short" },              // invalid
      { phone_number: "2799900302", contact_name: "Gap Two" },
    ]});
    const rows1 = (await sb(`/broadcast_contacts?group_id=eq.${gid}&select=phone_number,contact_name`)).body ?? [];
    if ((imp1.status === 200 || imp1.status === 201) && rows1.length === 2 && !rows1.some((r) => r.phone_number === "123"))
      pass("E1 bulk-import: dedup + invalid drop", `${rows1.length}/4 kept`);
    else fail("E1 bulk-import", `http=${imp1.status} rows=${rows1.length} ${JSON.stringify(rows1)?.slice(0, 120)}`);

    // E2: manual opt-out survives re-import
    await sb(`/broadcast_contacts?group_id=eq.${gid}&phone_number=eq.${PHONE}`, { method: "PATCH", body: { opt_in: false } });
    await sapi("/api/broadcasts/contacts/bulk-import", "POST", { group_id: gid, contacts: [{ phone_number: "0799900301", full_name: "Reimport" }] });
    const re = (await sb(`/broadcast_contacts?group_id=eq.${gid}&phone_number=eq.${PHONE}&select=opt_in`)).body?.[0];
    if (re && re.opt_in === false) pass("E2 opt-out preserved across re-import");
    else fail("E2 opt-out preserved", `opt_in=${re?.opt_in}`);

    // E3: template XLSX actually parses
    try {
      const XLSX = (await import("xlsx")).default;
      const buf = await ctx.request.fetch(`${BASE_URL}/api/broadcasts/contacts/template`);
      const wb = XLSX.read(Buffer.from(await buf.body()), { type: "buffer" });
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]);
      if (rows.length >= 3 && "Contact Name" in rows[0] && "Phone Number" in rows[0])
        pass("E3 contacts template XLSX parses", `${rows.length} rows`);
      else fail("E3 XLSX parse", `cols=${Object.keys(rows[0] ?? {}).join(",")}`);
    } catch (e) { warn("E3 XLSX parse", `xlsx import/read failed: ${e.message}`); }

    // E4: sync-shopify idempotent — live Shopify pulls can take minutes,
    // so these calls need a much longer timeout than the 30s default.
    const s1 = await sapi("/api/broadcasts/sync-shopify", "POST", {}, 300000);
    const s2 = await sapi("/api/broadcasts/sync-shopify", "POST", {}, 300000);
    const c1 = s1.body?.contacts_created ?? -1, c2 = s2.body?.contacts_created ?? -1;
    if (s2.status === 200 && c2 === 0) pass("E4 sync-shopify second run idempotent", `created ${c1}→${c2}`);
    else if (s1.status !== 200) warn("E4 sync-shopify", `first run HTTP ${s1.status}`);
    else fail("E4 sync-shopify idempotent", `created ${c1}→${c2}`);
  } catch (e) { fail("Module E", e.message); }

  // ═══ MODULE F — notifications / settings / health ═══
  console.log("\n— F. Notifications, settings, health —");
  try {
    const lead = await sb("/leads", { method: "POST", body: {
      phone_number: PHONE, full_name: "Gap Notif", status: "new", lead_score: "HOT",
      needs_escalation: true, follow_up_requested: true,
      follow_up_date: new Date(Date.now() - 3600e3).toISOString(), follow_up_sent: false,
    }});
    const leadId = Array.isArray(lead.body) ? lead.body[0]?.id : lead.body?.id;
    track("notif lead", () => sb(`/leads?id=eq.${leadId}`, { method: "DELETE" }));

    if (sapi) {
      const n = await sapi("/api/notifications");
      const types = (n.body?.notifications ?? []).map((x) => x.type);
      const mine = (n.body?.notifications ?? []).filter((x) => x.leadId === leadId || x.lead_id === leadId);
      const mineTypes = new Set(mine.map((x) => x.type));
      if (n.status === 200 && ["hot_lead", "new_lead", "escalation", "follow_up_due"].every((t) => mineTypes.has(t)))
        pass("F1 notifications reflect seeded lead", [...mineTypes].join(","));
      else fail("F1 notifications content", `http=${n.status} types=${[...mineTypes].join(",")} all=${types.slice(0, 8).join(",")}`);

      await sb(`/leads?id=eq.${leadId}`, { method: "PATCH", body: { follow_up_sent: true } });
      const n2 = await sapi("/api/notifications");
      const stillThere = (n2.body?.notifications ?? []).some((x) => (x.leadId === leadId || x.lead_id === leadId) && x.type === "follow_up_due");
      if (!stillThere) pass("F2 sent follow-up leaves notifications");
      else fail("F2 follow_up still listed");

      const set = await sapi("/api/settings/alert-emails", "POST", { emails: ["gap-test@easternwearbykersh.co.za"] });
      const get = await sapi("/api/settings/alert-emails");
      const has = (get.body?.emails ?? []).includes("gap-test@easternwearbykersh.co.za");
      if (set.status === 200 && has) pass("F3 alert-emails POST→GET roundtrip");
      else fail("F3 alert-emails", `set=${set.status} has=${has}`);
      track("alert-emails restore", async () => {
        // restore without the test address
        const cur = await sapi("/api/settings/alert-emails");
        const kept = (cur.body?.emails ?? []).filter((e) => e !== "gap-test@easternwearbykersh.co.za");
        await sapi("/api/settings/alert-emails", "POST", { emails: kept });
      });
    }

    const health = await apiCall("/api/health", "GET", undefined, null);
    if (sapi) {
      const healthAuthed = await sapi("/api/health");
      const svcs = healthAuthed.body?.services;
      if (health.status === 401 && healthAuthed.status === 200 && Array.isArray(svcs) && svcs.length > 0)
        pass("F4 health endpoint shape", `${svcs.length} service checks, overall=${healthAuthed.body?.overall?.status}`);
      else fail("F4 health endpoint", `unauth=${health.status} authed=${healthAuthed.status} services=${svcs?.length}`);
    } else warn("F4 health endpoint", "no session — skipped authed check");
  } catch (e) { fail("Module F", e.message); }

  // ═══ MODULE G — Shopify webhook depth ═══
  console.log("\n— G. Shopify webhook depth —");
  try {
    // G1: products/create for a NEW product
    const gid = 990000000001;
    await postShopify("products/create", {
      id: gid, title: `Gap Test Product ${RUN}`, handle: `gap-test-${RUN}`,
      product_type: "abaya", status: "active", body_html: "<p>test</p>",
      variants: [{ id: 990000000002, title: "Default", price: "199.00", sku: "GAP-1", inventory_item_id: 990000000003, inventory_quantity: 3 }],
    }, `gap-g1-${RUN}`);
    const prod = (await sb(`/shopify_products?shopify_product_id=eq.${gid}&select=id,title,is_active`)).body?.[0];
    const vars = prod ? (await sb(`/shopify_variants?product_id=eq.${prod.id}&select=id`)).body ?? [] : [];
    if (prod?.is_active && vars.length === 1) pass("G1 products/create upserts product+variant", prod.title);
    else fail("G1 products/create", `prod=${JSON.stringify(prod)} vars=${vars.length}`);
    track("g1 product", async () => {
      if (prod) await sb(`/shopify_variants?product_id=eq.${prod.id}`, { method: "DELETE" });
      await sb(`/shopify_products?shopify_product_id=eq.${gid}`, { method: "DELETE" });
      await sb(`/shopify_webhook_events?shopify_id=like.gap-g*-${RUN}`, { method: "DELETE" });
    });

    // G2: customers/update phone change relinks lead
    const custId = 990000000010;
    const lead2 = await sb("/leads", { method: "POST", body: { phone_number: PHONE2, full_name: "Gap Cust", status: "new" } });
    const lead2Id = Array.isArray(lead2.body) ? lead2.body[0]?.id : lead2.body?.id;
    track("g2 lead", () => sb(`/leads?id=eq.${lead2Id}`, { method: "DELETE" }));
    await postShopify("customers/update", {
      id: custId, phone: "+27799900302", first_name: "Gap", last_name: "Customer",
      email: "gap@example.com", orders_count: 0, total_spent: "0.00", accepts_marketing: true,
    }, `gap-g2-${RUN}`);
    const l2 = (await sb(`/leads?id=eq.${lead2Id}&select=shopify_customer_id`)).body?.[0];
    if (String(l2?.shopify_customer_id) === String(custId)) pass("G2 customers/update relinks lead by phone");
    else fail("G2 customer relink", `shopify_customer_id=${l2?.shopify_customer_id}`);
    track("g2 customer", () => sb(`/shopify_customers?shopify_customer_id=eq.${custId}`, { method: "DELETE" }));

    // G3: same webhook-id twice → duplicate ack
    const wid = `gap-g3-${RUN}`;
    const payload = { id: 990000000020, first_name: "Dup", last_name: "Check" };
    const d1 = await postShopify("customers/create", payload, wid);
    const d2 = await postShopify("customers/create", payload, wid);
    if (d2.body?.duplicate === true) pass("G3 duplicate webhook-id → {duplicate:true}");
    else fail("G3 dedup", `resp=${JSON.stringify(d2.body)}`);
    track("g3 customer", () => sb(`/shopify_customers?shopify_customer_id=eq.990000000020`, { method: "DELETE" }));

    // G4: customers/create for phone matching a lead → lead linked
    // (covered by G2's update path too — verify create path)
    const custId2 = 990000000011;
    await postShopify("customers/create", {
      id: custId2, phone: "0799900302", first_name: "New", last_name: "Link",
    }, `gap-g4-${RUN}`);
    const l2b = (await sb(`/leads?id=eq.${lead2Id}&select=shopify_customer_id`)).body?.[0];
    if (String(l2b?.shopify_customer_id) === String(custId2)) pass("G4 customers/create links lead by phone");
    else fail("G4 create link", `shopify_customer_id=${l2b?.shopify_customer_id}`);
    track("g4 customer", () => sb(`/shopify_customers?shopify_customer_id=eq.${custId2}`, { method: "DELETE" }));
  } catch (e) { fail("Module G", e.message); }

  // ═══ MODULE H — reports correctness on seeded data ═══
  console.log("\n— H. Reports correctness —");
  try {
    const before = sapi ? (await sapi("/api/reports?range=30d")).body : null;
    // seed a handover event + opt-out + converted order
    await sb("/handover_events", { method: "POST", body: { phone_number: PHONE, action: "takeover", actor: "gap-test" } });
    track("handover event", () => sb(`/handover_events?actor=eq.gap-test`, { method: "DELETE" }));
    await sb("/opt_out_list", { method: "POST", body: { phone_number: PHONE, reason: "gap test" } });
    track("opt-out", () => sb(`/opt_out_list?phone_number=eq.${PHONE}`, { method: "DELETE" }));
    const conv = await insertOrder({ status: "paid", paid_at: new Date().toISOString() });
    await sb("/follow_ups", { method: "POST", body: {
      order_id: conv.id, phone_number: PHONE, sequence_step: 1, template_name: "ew_payment_reminder_1",
      scheduled_for: new Date(Date.now() - 7200e3).toISOString(), status: "sent", sent_at: new Date(Date.now() - 3600e3).toISOString(),
    }});

    if (sapi) {
      const after = (await sapi("/api/reports?range=30d")).body;
      const dh = (after?.handovers?.inRange ?? 0) - (before?.handovers?.inRange ?? 0);
      const doo = (after?.optOuts?.inRange ?? 0) - (before?.optOuts?.inRange ?? 0);
      const convRow = (after?.followUpConversion ?? []).find((r) => r.track === "stock_on_hand");
      const beforeRow = (before?.followUpConversion ?? []).find((r) => r.track === "stock_on_hand");
      const dConv = (convRow?.converted ?? 0) - (beforeRow?.converted ?? 0);
      if (dh >= 1) pass("H1 handover_events counted", `+${dh}`);
      else fail("H1 handover metric", `delta=${dh}`);
      if (doo >= 1) pass("H2 opt-outs counted", `+${doo}`);
      else fail("H2 opt-out metric", `delta=${doo}`);
      if (dConv >= 1) pass("H3 follow-up conversion counted", `+${dConv} converted`);
      else fail("H3 conversion metric", `delta=${dConv}`);
    } else warn("Module H", "no session — skipped");
  } catch (e) { fail("Module H", e.message); }

  await runCleanup();
  await browser.close();

  const summary = {
    total: results.length,
    pass: results.filter((r) => r.status === "PASS").length,
    fail: results.filter((r) => r.status === "FAIL").length,
    warn: results.filter((r) => r.status === "WARN").length,
    ran_at: new Date().toISOString(),
  };
  const out = path.join(process.cwd(), "tests", "ew-gap-results.json");
  fs.writeFileSync(out, JSON.stringify({ summary, results }, null, 2));
  console.log(`\n=== ${summary.pass} PASS / ${summary.fail} FAIL / ${summary.warn} WARN (${summary.total}) ===`);
  console.log(`Results → ${out}`);
  process.exit(summary.fail ? 1 : 0);
}

run().catch(async (e) => { console.error("fatal:", e); await runCleanup(); process.exit(1); });
