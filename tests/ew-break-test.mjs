#!/usr/bin/env node
/**
 * Eastern Wear — Break-It Suite (tests/ew-break-test-plan.md)
 *
 * Tries to break the system. Result statuses:
 *   BROKE — the weakness was reproduced (this is a finding)
 *   HELD  — the system withstood the attempt
 *   SKIP  — could not run (precondition missing)
 *   ERROR — the test itself failed to execute
 *
 * Safety:
 *   - Spawns its OWN Next dev server (port 3300, .next-break) whose n8n, Meta
 *     Graph, error-alert and order-paid URLs all point at an in-process stub.
 *     META_ACCESS_TOKEN is replaced with a dummy, so no WhatsApp message can
 *     leave this machine and Layla/OpenRouter are never invoked.
 *   - Synthetic phones only (27799904xxx / 27799905xxxx).
 *   - The cron is only called when no real due follow-ups/stale orders exist.
 *   - Shopify draft orders created in Module B are real and are deleted.
 *
 * Usage:
 *   node --env-file=.env.local tests/ew-break-test.mjs [--module=A,B,...] [--skip-shopify]
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { chromium } from "playwright";
import { postWebhook } from "./lib/webhook.mjs";

const PORT = Number(process.env.BREAK_PORT || 3300);
const STUB_PORT = Number(process.env.BREAK_STUB_PORT || 4010);
const BASE_URL = `http://localhost:${PORT}`;
const STUB = `http://127.0.0.1:${STUB_PORT}`;
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const APP_SECRET = process.env.APP_SECRET;
const SHOPIFY_SECRET = process.env.SHOPIFY_WEBHOOK_SECRET || process.env.SHOPIFY_CLIENT_SECRET;
const STORE_DOMAIN = process.env.SHOPIFY_STORE_DOMAIN;
const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || "2025-01";
const TEST_EMAIL = process.env.TEST_EMAIL || "test@horizonafrica.co.za";
const TEST_PASSWORD = process.env.TEST_PASSWORD || "TestPass123!";

const RUN = `brk${Date.now().toString(36)}`;
const P = (n) => `27799904${String(n).padStart(3, "0")}`; // synthetic, 11 digits
const BULK = (n) => `2779995${String(n).padStart(4, "0")}`; // synthetic bulk range
const modArg = process.argv.find((a) => a.startsWith("--module="));
const MODULES = modArg ? modArg.split("=")[1].toUpperCase().split(",") : null;
const want = (m) => !MODULES || MODULES.includes(m);
const SKIP_SHOPIFY = process.argv.includes("--skip-shopify");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── results ──────────────────────────────────────────────────────────────────
const results = [];
function record(status, id, name, detail = "") {
  results.push({ id, name, status, detail });
  console.log(`  ${status.padEnd(5)} ${id} ${name}${detail ? ` — ${detail}` : ""}`);
}
const broke = (id, n, d) => record("BROKE", id, n, d);
const held = (id, n, d) => record("HELD", id, n, d);
const skip = (id, n, d) => record("SKIP", id, n, d);
async function t(id, name, fn) {
  try { await fn(); } catch (e) { record("ERROR", id, name, e.message?.slice(0, 200)); }
}

// ── stub (n8n + Meta Graph + alert + order-paid) ─────────────────────────────
const stub = {
  n8nMode: "ok", n8nDelay: 0, metaMode: "ok", metaDelay: 30, paidMode: "ok",
  n8nHits: [], metaSends: [], alerts: [], paidHits: [],
};
let metaSeq = 0;
const stubServer = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", async () => {
    let body = null; try { body = JSON.parse(raw); } catch { body = raw; }
    const send = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.url.startsWith("/n8n")) {
      stub.n8nHits.push({ at: Date.now(), body });
      if (stub.n8nDelay) await sleep(stub.n8nDelay);
      return stub.n8nMode === "500" ? send(500, { error: "stub n8n down" }) : send(200, { ok: true });
    }
    if (req.url.startsWith("/meta")) {
      if (req.method === "POST" && req.url.includes("/messages")) {
        if (stub.metaDelay) await sleep(stub.metaDelay);
        if (stub.metaMode === "fail") {
          stub.metaSends.push({ to: body?.to, template: body?.template?.name, ok: false });
          return send(400, { error: { message: "stub send failure", code: 131026 } });
        }
        const id = `wamid.stub-${RUN}-${++metaSeq}`;
        stub.metaSends.push({ to: body?.to, template: body?.template?.name, ok: true, id });
        return send(200, { messaging_product: "whatsapp", contacts: [{ input: body?.to, wa_id: body?.to }], messages: [{ id }] });
      }
      return send(200, { data: [] });
    }
    if (req.url.startsWith("/alert")) { stub.alerts.push({ at: Date.now(), body }); return send(200, { ok: true }); }
    if (req.url.startsWith("/paid")) {
      const ok = stub.paidMode === "ok";
      stub.paidHits.push({ at: Date.now(), ok, orderId: body?.order?.id });
      return ok ? send(200, { ok: true }) : send(500, { error: "stub paid hook down" });
    }
    send(404, {});
  });
});
const sendsTo = (phone) => stub.metaSends.filter((s) => s.to === phone);

// ── server under test ────────────────────────────────────────────────────────
let server;
// `next dev` with a custom distDir rewrites these two files — restore them afterwards.
const REWRITTEN = ["next-env.d.ts", "tsconfig.json"].map((f) => path.join(process.cwd(), f));
const originals = new Map(REWRITTEN.map((f) => [f, fs.readFileSync(f, "utf8")]));
async function startServer() {
  const env = {
    ...process.env,
    NEXT_DIST_DIR: ".next-break",
    N8N_WEBHOOK_URL: `${STUB}/n8n`,
    N8N_ERROR_WEBHOOK_URL: `${STUB}/alert`,
    N8N_ORDER_PAID_URL: `${STUB}/paid`,
    META_GRAPH_BASE: `${STUB}/meta`,
    META_ACCESS_TOKEN: "stub-token-never-valid",
    NEXT_PUBLIC_SITE_URL: BASE_URL,
  };
  delete env.N8N_ORDER_PAID_WEBHOOK_URL;
  server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "-p", String(PORT)], {
    env, cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"],
  });
  const log = fs.createWriteStream(path.join(process.cwd(), "tests", "ew-break-server.log"));
  server.stdout.pipe(log); server.stderr.pipe(log);
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try { const r = await fetch(`${BASE_URL}/login`); if (r.ok) return; } catch {}
    await sleep(1500);
  }
  throw new Error("break server did not start");
}

// ── helpers ──────────────────────────────────────────────────────────────────
async function sb(pathname, opts = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1${pathname}`, {
    method: opts.method || "GET",
    headers: {
      apikey: opts.key || SERVICE_KEY,
      Authorization: `Bearer ${opts.token || opts.key || SERVICE_KEY}`,
      "Content-Type": "application/json",
      Prefer: opts.prefer || "return=representation",
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body = null; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body };
}
const first = (r) => (Array.isArray(r.body) ? r.body[0] : r.body);
async function must(r, label) {
  if (r.status >= 300) throw new Error(`${label}: ${r.status} ${JSON.stringify(r.body)?.slice(0, 160)}`);
  return r;
}

async function api(p, method = "POST", body, auth = APP_SECRET, timeoutMs = 60_000) {
  const res = await fetch(`${BASE_URL}${p}`, {
    method, redirect: "manual",
    headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}

function msgPayload(messages, entryId = "BRK") {
  return {
    id: entryId,
    changes: [{ field: "messages", value: {
      messaging_product: "whatsapp",
      metadata: { display_phone_number: "27682477199", phone_number_id: "BRKPID" },
      contacts: [{ profile: { name: "Break Test" }, wa_id: messages[0].from }],
      messages,
    } }],
  };
}
const textMsg = (from, body, wamid = `wamid.${RUN}-${crypto.randomUUID().slice(0, 8)}`) =>
  ({ from, id: wamid, timestamp: `${Math.floor(Date.now() / 1000)}`, type: "text", text: { body } });
const inbound = (...entries) => ({ object: "whatsapp_business_account", entry: entries });
const sendText = (from, body, wamid) => postWebhook(BASE_URL, inbound(msgPayload([textMsg(from, body, wamid)])));

function shopifyHeaders(topic, raw, webhookId) {
  return {
    "Content-Type": "application/json",
    "x-shopify-topic": topic,
    "x-shopify-hmac-sha256": crypto.createHmac("sha256", SHOPIFY_SECRET).update(raw, "utf8").digest("base64"),
    ...(webhookId ? { "x-shopify-webhook-id": webhookId } : {}),
  };
}
async function postShopify(topic, payload, webhookId = `brk-${RUN}-${crypto.randomUUID().slice(0, 8)}`, wait = 2500) {
  const raw = JSON.stringify(payload);
  const res = await fetch(`${BASE_URL}/api/shopify/webhooks`, { method: "POST", headers: shopifyHeaders(topic, raw, webhookId), body: raw });
  const text = await res.text();
  let body = null; try { body = JSON.parse(text); } catch { body = text; }
  if (wait) await sleep(wait); // after() processing
  return { status: res.status, body, webhookId };
}

let draftSeq = Number(String(Date.now()).slice(-7)) * 100;
async function insertOrder(phone, over = {}) {
  const row = {
    id: crypto.randomUUID(), phone_number: phone, customer_name: "Break Test",
    order_track: "stock_on_hand",
    items: [{ variant_id: null, product_title: "Break Item", variant_title: null, sku: null, qty: 1, price_cents: 10000 }],
    subtotal_cents: 10000, delivery_fee_cents: 0, total_cents: 10000, currency: "ZAR",
    delivery_method: "collection", status: "pending_payment",
    shopify_draft_order_id: 9_000_000_000 + ++draftSeq,
    ...over,
  };
  await must(await sb("/orders", { method: "POST", body: row }), "order insert");
  return row;
}
const orderStatus = async (id) => first(await sb(`/orders?id=eq.${id}&select=status`))?.status;
const hoursAgo = (h) => new Date(Date.now() - h * 3600e3).toISOString();
async function insertFollowUp(order, phone, step, over = {}) {
  return first(await must(await sb("/follow_ups", { method: "POST", body: {
    order_id: order.id, phone_number: phone, sequence_step: step,
    template_name: `ew_payment_reminder_${step}`, scheduled_for: hoursAgo(0.1), status: "pending", ...over,
  } }), "follow_up insert"));
}
async function insertLead(phone, over = {}) {
  return first(await must(await sb("/leads", { method: "POST", body: { phone_number: phone, full_name: "Break Test", status: "new", ...over } }), "lead insert"));
}
let campaignId = null;
async function ensureCampaign() {
  if (campaignId) return campaignId;
  const c = first(await must(await sb("/campaigns", { method: "POST", body: { name: `brk_${RUN}`, status: "draft" } }), "campaign insert"));
  campaignId = c.id;
  return campaignId;
}
async function enrol(phone, status = "active") {
  return first(await must(await sb("/campaign_enrolments", { method: "POST", body: {
    campaign_id: await ensureCampaign(), phone_number: phone, current_step: 1, status,
  } }), "enrolment insert"));
}
const optedOut = async (phone) => ((await sb(`/opt_out_list?phone_number=eq.${phone}&select=id`)).body ?? []).length > 0;

/** Refuse to run the cron if it would touch real (non-test) data. */
async function cronSafe() {
  const now = new Date().toISOString();
  const notOurs = "phone_number=not.like.27799904*";
  const [l, f, o] = await Promise.all([
    sb(`/leads?follow_up_requested=eq.true&follow_up_sent=eq.false&follow_up_date=lte.${now}&status=not.in.(converted,lost)&${notOurs}&select=id&limit=1`),
    sb(`/follow_ups?status=eq.pending&scheduled_for=lte.${now}&${notOurs}&select=id&limit=1`),
    sb(`/orders?status=eq.pending_payment&created_at=lt.${hoursAgo(24)}&${notOurs}&select=id&limit=1`),
  ]);
  return (l.body?.length ?? 1) + (f.body?.length ?? 1) + (o.body?.length ?? 1) === 0;
}
async function cron(id) {
  if (!(await cronSafe())) { skip(id, "cron guarded", "real due follow-ups or stale orders exist — not running cron"); return null; }
  return api("/api/follow-ups/cron");
}

async function shopifyToken() {
  if (process.env.SHOPIFY_ADMIN_ACCESS_TOKEN) return process.env.SHOPIFY_ADMIN_ACCESS_TOKEN;
  const res = await fetch(`https://${STORE_DOMAIN}/admin/oauth/access_token`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: process.env.SHOPIFY_CLIENT_ID, client_secret: process.env.SHOPIFY_CLIENT_SECRET, grant_type: "client_credentials" }),
  });
  if (!res.ok) throw new Error(`Shopify token HTTP ${res.status}`);
  return (await res.json()).access_token;
}
async function deleteShopifyDraft(id) {
  const res = await fetch(`https://${STORE_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}/draft_orders/${id}.json`, {
    method: "DELETE", headers: { "X-Shopify-Access-Token": await shopifyToken() },
  });
  if (!res.ok && res.status !== 404) throw new Error(`draft ${id} delete HTTP ${res.status}`);
}

// session (Playwright) — only needed for cookie-authenticated routes
let browser, ctx, sapi;
async function ensureSession() {
  if (sapi) return sapi;
  browser = await chromium.launch({ headless: true });
  ctx = await browser.newContext();
  const page = await ctx.newPage();
  let ok = false;
  for (let i = 0; i < 3 && !ok; i++) {
    await page.goto(`${BASE_URL}/login`, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForTimeout(2500);
    await page.locator("#email").fill(TEST_EMAIL);
    await page.locator("#password").fill(TEST_PASSWORD);
    await page.locator("button[type='submit']").click();
    await page.waitForURL("**/dashboard", { timeout: 45000 }).catch(() => {});
    ok = page.url().includes("/dashboard");
  }
  if (!ok) throw new Error("dashboard login failed");
  sapi = async (p, method = "GET", data, timeout = 120_000) => {
    const r = await ctx.request.fetch(`${BASE_URL}${p}`, { method, data, timeout, headers: { "Content-Type": "application/json" } });
    const text = await r.text();
    let body = null; try { body = JSON.parse(text); } catch { body = text; }
    return { status: r.status(), body };
  };
  return sapi;
}
const groups = [];
async function makeGroup(label) {
  const g = first(await must(await sb("/broadcast_groups", { method: "POST", body: { group_name: `brk_${label}_${RUN}`, group_label: `Break ${label} ${RUN}` } }), "group insert"));
  groups.push(g.id);
  return g.id;
}
async function insertContacts(groupId, phones) {
  for (let i = 0; i < phones.length; i += 500) {
    await must(await sb("/broadcast_contacts", { method: "POST", prefer: "return=minimal",
      body: phones.slice(i, i + 500).map((p) => ({ phone_number: p, contact_name: "Break", group_id: groupId, opt_in: true })) }), "contacts insert");
  }
}

// ── cleanup ──────────────────────────────────────────────────────────────────
const shopifyDrafts = [];
async function cleanup() {
  const del = (p) => sb(p, { method: "DELETE", prefer: "return=minimal" }).catch(() => {});
  for (const id of shopifyDrafts) { try { await deleteShopifyDraft(id); } catch (e) { console.log(`  cleanup draft ${id}: ${e.message}`); } }
  const orders = (await sb(`/orders?or=(phone_number.like.27799904*,phone_number.like.2779995*)&select=id`)).body ?? [];
  for (const o of orders) { await del(`/order_events?order_id=eq.${o.id}`); await del(`/follow_ups?order_id=eq.${o.id}`); }
  for (const pat of ["27799904*", "2779995*", "0799904*", "%2B27799904*"]) {
    for (const tbl of ["follow_ups", "orders", "opt_out_list", "campaign_classifications", "calling_queue", "campaign_interactions", "campaign_errors", "campaign_enrolments", "inbound_webhook_messages", "handover_events", "conversations", "message_delivery_failures", "leads"]) {
      await del(`/${tbl}?phone_number=like.${pat}`);
    }
  }
  await del(`/message_delivery_failures?recipient_phone=like.27799904*`);
  await del(`/leads?human_takeover_by=eq.brk-test`);
  await del(`/handover_events?actor=eq.brk-test`);
  for (const gid of groups) { await del(`/broadcast_contacts?group_id=eq.${gid}`); }
  const hist = (await sb(`/broadcast_history?campaign_name=like.brk_*&select=id`)).body ?? [];
  for (const h of hist) { await del(`/broadcast_messages?broadcast_id=eq.${h.id}`); await del(`/broadcast_history?id=eq.${h.id}`); }
  for (const gid of groups) { await del(`/broadcast_groups?id=eq.${gid}`); }
  await del(`/shopify_webhook_events?shopify_id=like.brk-*`);
  if (campaignId) {
    await del(`/campaign_audit_log?campaign_id=eq.${campaignId}`);
    await del(`/campaigns?id=eq.${campaignId}`);
  }
  if (browser) await browser.close().catch(() => {});
  if (server) { server.kill("SIGTERM"); await sleep(1500); }
  for (const [f, content] of originals) fs.writeFileSync(f, content);
  stubServer.close();
}

// ═════════════════════════════════════════════════════════════════════════════
async function moduleA() {
  console.log("\n— A. Opt-out and consent —");
  await t("A1", "STOP with no campaign enrolment", async () => {
    await sendText(P(1), "STOP");
    await sleep(800);
    (await optedOut(P(1))) ? held("A1", "STOP without enrolment → opt-out recorded")
      : broke("A1", "STOP without enrolment is NOT recorded as opt-out", "no opt_out_list row");
  });
  await t("A2", "STOP after enrolment already classified", async () => {
    await enrol(P(2), "interested");
    await sendText(P(2), "STOP");
    await sleep(800);
    (await optedOut(P(2))) ? held("A2", "STOP after classification → opt-out recorded")
      : broke("A2", "STOP from an 'interested' enrolment is NOT recorded as opt-out");
  });
  await t("A5", "STOP wording variants", async () => {
    const variants = ["Stop.", "STOP!!", "stop please", "pls stop messaging me", "Unsubscribe me", "stop 🛑", "hou op", "STOP ALL"];
    const missed = [];
    for (let i = 0; i < variants.length; i++) {
      const ph = P(40 + i);
      await enrol(ph, "active");
      await sendText(ph, variants[i]);
      await sleep(400);
      if (!(await optedOut(ph))) missed.push(variants[i]);
    }
    missed.length ? broke("A5", "common STOP variants not treated as opt-out", `${missed.length}/${variants.length} missed: ${missed.join(" | ")}`)
      : held("A5", "all STOP variants opted out");
  });
  await t("A6", "STOP as button / interactive reply", async () => {
    await enrol(P(3), "active"); await enrol(P(4), "active");
    const ts = `${Math.floor(Date.now() / 1000)}`;
    await postWebhook(BASE_URL, inbound(msgPayload([{ from: P(3), id: `wamid.${RUN}-a6b`, timestamp: ts, type: "button", button: { text: "STOP", payload: "STOP" } }])));
    await postWebhook(BASE_URL, inbound(msgPayload([{ from: P(4), id: `wamid.${RUN}-a6i`, timestamp: ts, type: "interactive", interactive: { type: "button_reply", button_reply: { id: "stop", title: "Stop" } } }])));
    await sleep(800);
    const b = await optedOut(P(3)), i = await optedOut(P(4));
    b && i ? held("A6", "button + interactive STOP opted out") : broke("A6", "STOP via button/interactive missed", `button=${b} interactive=${i}`);
  });
  await t("A3", "lead follow-up to an opted-out phone", async () => {
    await insertLead(P(10), { follow_up_requested: true, follow_up_sent: false, follow_up_date: hoursAgo(1) });
    await must(await sb("/opt_out_list", { method: "POST", body: { phone_number: P(10), reason: "break test" } }), "opt-out");
    if (!(await cron("A3"))) return;
    sendsTo(P(10)).length ? broke("A3", "lead follow-up SENT to an opted-out phone", `${sendsTo(P(10)).length} send(s)`)
      : held("A3", "opted-out lead follow-up suppressed");
  });
  await t("A4", "order reminder to an opted-out phone", async () => {
    const o = await insertOrder(P(11), { created_at: hoursAgo(5) });
    const fu = await insertFollowUp(o, P(11), 1);
    await must(await sb("/opt_out_list", { method: "POST", body: { phone_number: P(11), reason: "break test" } }), "opt-out");
    if (!(await cron("A4"))) return;
    const st = first(await sb(`/follow_ups?id=eq.${fu.id}&select=status`))?.status;
    sendsTo(P(11)).length ? broke("A4", "order reminder SENT to opted-out phone") : held("A4", "order reminder suppressed for opt-out", `follow_up=${st}`);
  });
  await t("A7", "opt-out stored in local format (0…)", async () => {
    const o = await insertOrder(P(12), { created_at: hoursAgo(5) });
    await insertFollowUp(o, P(12), 1);
    await must(await sb("/opt_out_list", { method: "POST", body: { phone_number: `0${P(12).slice(2)}`, reason: "break test" } }), "opt-out");
    if (!(await cron("A7"))) return;
    sendsTo(P(12)).length ? broke("A7", "opt-out row in 0… format is ignored — reminder sent", "exact-match lookup on normalised phone")
      : held("A7", "local-format opt-out honoured");
  });
  await t("A8", "opt-out list larger than 1,000 rows", async () => {
    const s = await ensureSession();
    const phones = Array.from({ length: 1100 }, (_, i) => BULK(i));
    for (let i = 0; i < phones.length; i += 500) {
      await must(await sb("/opt_out_list", { method: "POST", prefer: "return=minimal", body: phones.slice(i, i + 500).map((p) => ({ phone_number: p, reason: "break test bulk" })) }), "bulk opt-out");
    }
    const gid = await makeGroup("a8");
    await insertContacts(gid, phones); // every contact is opted out → zero sends expected
    const before = stub.metaSends.length;
    const r = await s("/api/broadcasts/send", "POST", { template_name: "brk_stub_template", group_id: gid, campaign_name: `brk_a8_${RUN}` });
    const sent = stub.metaSends.length - before;
    sent > 0 ? broke("A8", "broadcast messaged opted-out contacts once opt-out list exceeds 1,000 rows", `${sent} of 1100 opted-out contacts were sent to (http ${r.status}, skipped=${r.body?.skipped_opted_out})`)
      : held("A8", "all 1,100 opted-out contacts skipped", `http ${r.status}`);
  });
}

async function moduleB() {
  console.log("\n— B. Money and stock integrity —");
  const paidPayload = (o, over = {}) => ({
    id: 8_000_000_000 + ++draftSeq, name: `#BRK${draftSeq}`, processed_at: new Date().toISOString(),
    total_price: "100.00", financial_status: "paid", draft_order_id: o.shopify_draft_order_id,
    note_attributes: [{ name: "layla_order_id", value: o.id }], ...over,
  });
  await t("B4", "paid webhook for an EXPIRED order", async () => {
    const o = await insertOrder(P(100), { status: "expired", created_at: hoursAgo(30) });
    const a0 = stub.alerts.length;
    await postShopify("orders/paid", paidPayload(o));
    const st = await orderStatus(o.id), alerted = stub.alerts.length > a0;
    !alerted ? broke("B4", "expired order paid later — no staff alert raised", `final status=${st}`)
      : held("B4", "expired-then-paid raised a staff alert", `final status=${st}`);
  });
  await t("B5", "paid amount lower than order total", async () => {
    const o = await insertOrder(P(101));
    const a0 = stub.alerts.length;
    await postShopify("orders/paid", paidPayload(o, { total_price: "1.00" }));
    const st = await orderStatus(o.id);
    st === "paid" && stub.alerts.length === a0 ? broke("B5", "order marked paid although Shopify total was R1 vs R100 expected — no mismatch flag")
      : held("B5", "amount mismatch not silently accepted", `status=${st}`);
  });
  await t("B6", "orders/paid with financial_status=pending", async () => {
    const o = await insertOrder(P(102));
    await postShopify("orders/paid", paidPayload(o, { financial_status: "pending" }));
    const st = await orderStatus(o.id);
    st === "paid" ? broke("B6", "financial_status is never checked — 'pending' payload marks order paid") : held("B6", "non-paid financial_status ignored", `status=${st}`);
  });
  await t("B7", "paid webhook for cancelled / handed_to_orders orders", async () => {
    const c = await insertOrder(P(103), { status: "cancelled" });
    const h = await insertOrder(P(103), { status: "handed_to_orders", order_track: "imported" });
    await postShopify("orders/paid", paidPayload(c)); await postShopify("orders/paid", paidPayload(h));
    const sc = await orderStatus(c.id), sh = await orderStatus(h.id);
    sc === "paid" || sh === "paid" ? broke("B7", "terminal-state orders silently flip to paid", `cancelled→${sc}, handed_to_orders→${sh}`)
      : held("B7", "terminal states not overwritten", `cancelled→${sc}, handed_to_orders→${sh}`);
  });
  await t("B8", "foreign order whose note contains a Layla order UUID", async () => {
    const o = await insertOrder(P(104));
    await postShopify("orders/paid", { id: 8_000_000_000 + ++draftSeq, name: "#WEB-BRK", total_price: "20.00", note: `gift for order ${o.id} please`, note_attributes: [] });
    const st = await orderStatus(o.id);
    st === "paid" ? broke("B8", "any Shopify order with the UUID in its customer note marks the Layla order paid") : held("B8", "note UUID alone does not match", `status=${st}`);
  });
  await t("B9", "source_identifier digits collide with a draft id", async () => {
    const o = await insertOrder(P(105));
    await postShopify("orders/paid", { id: 8_000_000_000 + ++draftSeq, name: "#POS-BRK", total_price: "20.00", source_identifier: `pos-${o.shopify_draft_order_id}`, note_attributes: [] });
    const st = await orderStatus(o.id);
    st === "paid" ? broke("B9", "unrelated order matched through digits in source_identifier") : held("B9", "source_identifier collision not matched", `status=${st}`);
  });
  await t("B10", "paid notification lost when n8n is down on first delivery", async () => {
    const o = await insertOrder(P(106));
    const payload = paidPayload(o); const wid = `brk-${RUN}-b10`;
    stub.paidMode = "500";
    await postShopify("orders/paid", payload, wid);
    stub.paidMode = "ok";
    const retry = await postShopify("orders/paid", payload, wid); // Shopify redelivery, same webhook id
    const okHits = stub.paidHits.filter((h) => h.orderId === o.id && h.ok).length;
    const ev = first(await sb(`/shopify_webhook_events?shopify_id=eq.${wid}&select=processed,error`));
    okHits === 0 ? broke("B10", "customer/staff paid confirmation is never delivered after an n8n outage", `order=${await orderStatus(o.id)}, retry=${JSON.stringify(retry.body)}, event processed=${ev?.processed}`)
      : held("B10", "paid notification delivered on retry");
  });
  await t("B11", "refund / cancellation after payment", async () => {
    const o = await insertOrder(P(107), { status: "paid", paid_at: new Date().toISOString(), shopify_order_id: 8_000_000_000 + ++draftSeq });
    const sid = first(await sb(`/orders?id=eq.${o.id}&select=shopify_order_id`))?.shopify_order_id;
    await postShopify("orders/cancelled", { id: sid, cancelled_at: new Date().toISOString(), financial_status: "refunded" });
    await postShopify("refunds/create", { id: 1, order_id: sid });
    const st = await orderStatus(o.id);
    st === "paid" ? broke("B11", "refunded/cancelled Shopify order still shows as paid (topics unhandled) — revenue overstated") : held("B11", "refund reflected", `status=${st}`);
  });

  if (SKIP_SHOPIFY) return skip("B1/B2/B13", "live Shopify order tests", "--skip-shopify");
  let variant = null;
  await t("B0", "find in-stock variant", async () => {
    const rows = (await sb("/shopify_variants?select=shopify_variant_id,price_cents,shopify_products!inner(title,is_active)&available=eq.true&inventory_item_id=not.is.null&shopify_products.is_active=eq.true&order=price_cents.asc&limit=40")).body ?? [];
    for (const row of rows) {
      const live = (await api(`/api/shopify/stock?variant_id=${row.shopify_variant_id}`, "GET")).body?.results?.[0];
      if (live?.available && live.inventory_qty >= 1 && live.inventory_qty <= 20) { variant = { ...row, qty: live.inventory_qty }; break; }
    }
    if (!variant) skip("B0", "no in-stock variant with 1–20 units found");
  });
  if (!variant) return;
  const create = (phone, over = {}) => api("/api/orders/create", "POST", {
    phone, delivery_method: "collection", items: [{ variant_id: variant.shopify_variant_id, qty: 1 }], customer: { name: "Break Test" }, ...over,
  }, APP_SECRET, 90_000);
  const trackDraft = async (r) => {
    if (r.status !== 201) return;
    const d = first(await sb(`/orders?id=eq.${r.body.order_id}&select=shopify_draft_order_id`))?.shopify_draft_order_id;
    if (d) shopifyDrafts.push(d);
  };
  await t("B1", "same order submitted twice (n8n retry)", async () => {
    const [a, b] = await Promise.all([create(P(110)), create(P(110))]);
    await trackDraft(a); await trackDraft(b);
    a.status === 201 && b.status === 201 && a.body.order_id !== b.body.order_id
      ? broke("B1", "duplicate submission creates two orders and two payment links (no idempotency key)", `${a.body.order_number} + ${b.body.order_number}`)
      : held("B1", "duplicate order suppressed", `http ${a.status}/${b.status}`);
  });
  await t("B2", "two customers order the full remaining stock", async () => {
    const a0 = stub.alerts.length;
    const [a, b] = await Promise.all([
      create(P(111), { items: [{ variant_id: variant.shopify_variant_id, qty: variant.qty }] }),
      create(P(112), { items: [{ variant_id: variant.shopify_variant_id, qty: variant.qty }] }),
    ]);
    await trackDraft(a); await trackDraft(b);
    a.status === 201 && b.status === 201
      ? broke("B2", "oversell: both customers got payment links for the same last units, no staff alert", `variant stock ${variant.qty}, alerts raised=${stub.alerts.length - a0}`)
      : held("B2", "second order rejected", `http ${a.status}/${b.status}`);
  });
  await t("B13", "delivery order with R0 delivery fee", async () => {
    const r = await create(P(113), { delivery_method: "delivery", delivery_fee_cents: 0, delivery_address: { address1: "1 Break Street", city: "Durban", zip: "4001" } });
    await trackDraft(r);
    r.status === 201 ? broke("B13", "delivery order accepted with a R0 fee — fee is whatever the caller (the AI) sends, no server-side minimum", `total_cents=${r.body.total_cents}`)
      : held("B13", "zero delivery fee rejected", `http ${r.status}`);
  });
}

async function moduleC() {
  console.log("\n— C. Concurrency and double-sends —");
  await t("C1", "lead follow-up, 5 parallel cron runs", async () => {
    await insertLead(P(20), { follow_up_requested: true, follow_up_sent: false, follow_up_date: hoursAgo(1) });
    if (!(await cronSafe())) return skip("C1", "cron guarded");
    stub.metaDelay = 400;
    await Promise.all(Array.from({ length: 5 }, () => api("/api/follow-ups/cron")));
    stub.metaDelay = 30;
    const n = sendsTo(P(20)).length;
    n > 1 ? broke("C1", "overlapping cron runs send the same lead follow-up multiple times", `${n} sends`) : held("C1", "lead follow-up sent once", `${n} send`);
  });
  await t("C2", "order reminder, 5 parallel cron runs", async () => {
    const o = await insertOrder(P(21), { created_at: hoursAgo(5) });
    await insertFollowUp(o, P(21), 1);
    if (!(await cronSafe())) return skip("C2", "cron guarded");
    stub.metaDelay = 400;
    await Promise.all(Array.from({ length: 5 }, () => api("/api/follow-ups/cron")));
    stub.metaDelay = 30;
    const n = sendsTo(P(21)).length;
    const step2 = ((await sb(`/follow_ups?order_id=eq.${o.id}&sequence_step=eq.2&select=id`)).body ?? []).length;
    n > 1 || step2 > 1 ? broke("C2", "order reminder double-sent under parallel cron", `${n} sends, ${step2} step-2 rows`) : held("C2", "order reminder claimed once", `${n} send, ${step2} step-2 row`);
  });
  await t("C3", "broadcast double-click", async () => {
    const s = await ensureSession();
    const gid = await makeGroup("c3");
    const phones = [P(200), P(201), P(202)];
    await insertContacts(gid, phones);
    const body = { template_name: "brk_stub_template", group_id: gid, campaign_name: `brk_c3_${RUN}` };
    await Promise.all([s("/api/broadcasts/send", "POST", body), s("/api/broadcasts/send", "POST", body)]);
    const n = phones.reduce((a, p) => a + sendsTo(p).length, 0);
    n > phones.length ? broke("C3", "two identical broadcast submissions both send — every contact messaged twice", `${n} sends to ${phones.length} contacts`) : held("C3", "duplicate broadcast suppressed");
  });
  await t("C5", "same inbound wamid delivered 5× in parallel", async () => {
    const w = `wamid.${RUN}-c5`;
    stub.n8nDelay = 300;
    await Promise.all(Array.from({ length: 5 }, () => sendText(P(22), "hello", w)));
    stub.n8nDelay = 0;
    const n = stub.n8nHits.filter((h) => JSON.stringify(h.body).includes(w)).length;
    n > 1 ? broke("C5", "parallel duplicate deliveries all reach n8n — Layla would answer the same message repeatedly", `${n} forwards for one wamid`) : held("C5", "duplicate deliveries forwarded once");
  });
  await t("C6", "n8n 500 then Meta retry", async () => {
    await enrol(P(23), "active");
    const w = `wamid.${RUN}-c6`;
    stub.n8nMode = "500";
    const r1 = await sendText(P(23), "I am interested", w);
    stub.n8nMode = "ok";
    const r2 = await sendText(P(23), "I am interested", w);
    const rows = ((await sb(`/campaign_interactions?phone_number=eq.${P(23)}&message_type=eq.inbound&select=id`)).body ?? []).length;
    rows > 1 ? broke("C6", "retry after n8n failure duplicates the campaign interaction", `${rows} rows`) : held("C6", "retry after n8n failure not duplicated", `first http ${r1.status}, retry http ${r2.status}, ${rows} interaction row`);
  });
  await t("C7", "orders/paid ×3 in parallel with different webhook ids", async () => {
    const o = await insertOrder(P(24));
    const payload = { id: 8_000_000_000 + ++draftSeq, name: "#BRKC7", total_price: "100.00", draft_order_id: o.shopify_draft_order_id, note_attributes: [{ name: "layla_order_id", value: o.id }] };
    await Promise.all([1, 2, 3].map((i) => postShopify("orders/paid", payload, `brk-${RUN}-c7-${i}`, 0)));
    await sleep(4000);
    const events = ((await sb(`/order_events?order_id=eq.${o.id}&event=eq.paid&select=id`)).body ?? []).length;
    const hits = stub.paidHits.filter((h) => h.orderId === o.id).length;
    events > 1 || hits > 1 ? broke("C7", "parallel paid webhooks produce duplicate paid events/notifications", `${events} paid events, ${hits} notifications`) : held("C7", "parallel paid webhooks processed once", `${events} event, ${hits} notification`);
  });
  await t("C9", "take-over / release race", async () => {
    await insertLead(P(25));
    await Promise.all(Array.from({ length: 10 }, (_, i) => api("/api/handover", "POST", { phone: P(25), take_over: i % 2 === 0, by: "brk-test" })));
    const flag = first(await sb(`/leads?phone_number=eq.${P(25)}&select=human_takeover`))?.human_takeover;
    const last = first(await sb(`/handover_events?phone_number=eq.${P(25)}&order=created_at.desc&limit=1&select=action`))?.action;
    (flag ? "takeover" : "release") !== last ? broke("C9", "lead flag and handover audit log disagree after concurrent toggles", `flag=${flag}, last event=${last}`) : held("C9", "flag matches last audit event", `flag=${flag}`);
  });
}

async function moduleD() {
  console.log("\n— D. Timing and state machine —");
  await t("D1", "reminder 2 sends inside the 24h payment window", async () => {
    // Fixed cadence: reminders at +4h/+12h/+20h, all inside the 24h link
    // TTL — step 2 must send while the order is still payable. A 13h-old
    // order has passed its +12h step but is not yet expired.
    const o = await insertOrder(P(30), { created_at: hoursAgo(13) });
    await insertFollowUp(o, P(30), 1, { status: "sent", sent_at: hoursAgo(9) });
    const f2 = await insertFollowUp(o, P(30), 2);
    if (!(await cron("D1"))) return;
    const st = await orderStatus(o.id);
    const f2s = first(await sb(`/follow_ups?id=eq.${f2.id}&select=status`))?.status;
    sendsTo(P(30)).length
      ? held("D1", "reminder 2 sent before expiry", `order=${st}, step 2=${f2s}`)
      : broke("D1", "reminder 2 did not send inside the payment window", `order=${st}, step 2=${f2s}`);
  });
  await t("D2", "reminder fails at Meta", async () => {
    const o = await insertOrder(P(31), { created_at: hoursAgo(5) });
    const f = await insertFollowUp(o, P(31), 1);
    if (!(await cronSafe())) return skip("D2", "cron guarded");
    stub.metaMode = "fail";
    await api("/api/follow-ups/cron");
    stub.metaMode = "ok";
    await api("/api/follow-ups/cron"); // next run: is it retried?
    const st = first(await sb(`/follow_ups?id=eq.${f.id}&select=status,error`));
    const step2 = ((await sb(`/follow_ups?order_id=eq.${o.id}&sequence_step=eq.2&select=id`)).body ?? []).length;
    const okSends = sendsTo(P(31)).filter((s) => s.ok).length;
    st?.status === "failed" && okSends === 0 && step2 === 0
      ? broke("D2", "one failed send ends the whole reminder sequence — no retry, no next step", `status=${st.status}, error=${st.error}`)
      : held("D2", "failed reminder recovered", `status=${st?.status}, ok sends=${okSends}, step-2 rows=${step2}`);
  });
  await t("D5", "order reminder during human takeover", async () => {
    const lead = await insertLead(P(32), { human_takeover: true, human_takeover_at: new Date().toISOString(), human_takeover_by: "brk-test" });
    const o = await insertOrder(P(32), { created_at: hoursAgo(5), lead_id: lead.id });
    await insertFollowUp(o, P(32), 1, { lead_id: lead.id });
    if (!(await cron("D5"))) return;
    sendsTo(P(32)).length ? broke("D5", "automated payment reminder sent while a human agent owns the conversation") : held("D5", "reminder held during takeover");
  });
  await t("D6", "two pending orders, same customer", async () => {
    const o1 = await insertOrder(P(33), { created_at: hoursAgo(5) }), o2 = await insertOrder(P(33), { created_at: hoursAgo(5) });
    await insertFollowUp(o1, P(33), 1); await insertFollowUp(o2, P(33), 1);
    if (!(await cron("D6"))) return;
    const n = sendsTo(P(33)).length;
    n > 1 ? broke("D6", "customer with two unpaid orders gets parallel reminder sequences", `${n} reminders in one run`) : held("D6", "reminders consolidated", `${n} send`);
  });
  await t("D7", "human takeover never released", async () => {
    await insertLead(P(34), { human_takeover: true, human_takeover_at: hoursAgo(24 * 30), human_takeover_by: "brk-test" });
    const w = `wamid.${RUN}-d7`; const a0 = stub.alerts.length;
    await sendText(P(34), "hello? is anyone there?", w);
    const hit = stub.n8nHits.find((h) => JSON.stringify(h.body).includes(w));
    hit?.body?._layla_context?.human_takeover === true && stub.alerts.length === a0
      ? broke("D7", "30-day-old takeover still silences Layla — no auto-release, no staff alert for the waiting customer")
      : held("D7", "stale takeover handled", `takeover flag=${hit?.body?._layla_context?.human_takeover}`);
  });
}

async function moduleE() {
  console.log("\n— E. WhatsApp webhook —");
  await t("E1", "batched payload: second message is STOP", async () => {
    await enrol(P(50), "active");
    const m = [textMsg(P(50), "hello"), textMsg(P(50), "STOP")];
    await postWebhook(BASE_URL, inbound(msgPayload(m)));
    await sleep(800);
    const markers = ((await sb(`/inbound_webhook_messages?phone_number=eq.${P(50)}&select=wamid`)).body ?? []).length;
    !(await optedOut(P(50))) ? broke("E1", "only the first message of a batched webhook is processed — a STOP in the batch is ignored", `${markers}/2 dedup markers written`)
      : held("E1", "all messages in batch processed");
  });
  await t("E2", "payload with two entries from different customers", async () => {
    const en = await enrol(P(52), "active");
    await postWebhook(BASE_URL, inbound(msgPayload([textMsg(P(51), "hi")], "BRK1"), msgPayload([textMsg(P(52), "yes I want to order")], "BRK2")));
    await sleep(800);
    const st = first(await sb(`/campaign_enrolments?id=eq.${en.id}&select=status`))?.status;
    st === "active" ? broke("E2", "second customer's message in a multi-entry webhook is never processed by the app layer", `enrolment still '${st}'`) : held("E2", "all entries processed", `enrolment=${st}`);
  });
  await t("E5", "n8n hangs", async () => {
    stub.n8nDelay = 20_000;
    const t0 = Date.now();
    let status = "client-timeout";
    try { status = (await postWebhook(BASE_URL, inbound(msgPayload([textMsg(P(53), "hi")])))).status; } catch {}
    stub.n8nDelay = 0;
    const secs = Math.round((Date.now() - t0) / 1000);
    secs >= 19 ? broke("E5", "no timeout on the n8n forward — the webhook request hangs as long as n8n does (Meta expects an ack within seconds)", `waited ${secs}s, http ${status}`)
      : held("E5", "forward timed out promptly", `${secs}s, http ${status}`);
  });
  await t("E6", "n8n returns 500", async () => {
    const a0 = stub.alerts.length;
    stub.n8nMode = "500";
    const r = await sendText(P(54), "I want to order the blue co-ord");
    stub.n8nMode = "ok";
    const stored = ((await sb(`/conversations?phone_number=eq.${P(54)}&select=id`)).body ?? []).length;
    r.status >= 500 && stub.alerts.length > a0
      ? held("E6", "n8n failure surfaces as 5xx (Meta will retry) and staff are alerted", `http ${r.status}; message persisted app-side: ${stored ? "yes" : "no — recovery depends entirely on Meta's retry"}`)
      : broke("E6", "n8n failure swallowed", `http ${r.status}, alerts=${stub.alerts.length - a0}`);
  });
  await t("E9", "unusual message types", async () => {
    const ts = `${Math.floor(Date.now() / 1000)}`; const bad = [];
    for (const [i, m] of [
      { type: "order", order: { catalog_id: "1", product_items: [{ product_retailer_id: "x", quantity: 1 }] } },
      { type: "system", system: { body: "User changed number", type: "user_changed_number" } },
      { type: "unsupported", errors: [{ code: 131051 }] },
      { type: "request_welcome" },
      { type: "text", text: { body: "x".repeat(60_000) } },
      { type: "text", text: { body: "\u200b\u200b\u202e" } },
    ].entries()) {
      const r = await postWebhook(BASE_URL, inbound(msgPayload([{ from: P(55), id: `wamid.${RUN}-e9-${i}`, timestamp: ts, ...m }])));
      if (r.status >= 500) bad.push(`${m.type}→${r.status}`);
    }
    bad.length ? broke("E9", "unusual message types crash the webhook", bad.join(", ")) : held("E9", "6 unusual message types accepted without 5xx");
  });
  await t("E12", "Meta reports reminder undeliverable (131050)", async () => {
    const o = await insertOrder(P(56), { created_at: hoursAgo(5) });
    const w = `wamid.${RUN}-e12`;
    const f = await insertFollowUp(o, P(56), 1, { status: "sent", sent_at: hoursAgo(1), meta_message_id: w });
    await insertFollowUp(o, P(56), 2, { scheduled_for: new Date(Date.now() + 3600e3).toISOString() });
    await postWebhook(BASE_URL, inbound({ id: "BRK", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: "BRKPID" },
      statuses: [{ id: w, status: "failed", timestamp: `${Math.floor(Date.now() / 1000)}`, recipient_id: P(56), errors: [{ code: 131050, title: "User has opted out of marketing messages", message: "blocked" }] }] } }] }));
    await sleep(1200);
    const st = first(await sb(`/follow_ups?id=eq.${f.id}&select=status,error`));
    const next = first(await sb(`/follow_ups?order_id=eq.${o.id}&sequence_step=eq.2&select=status`))?.status;
    st?.status === "sent" && next === "pending"
      ? broke("E12", "delivery failure callbacks never reach follow_ups — reminder still shows 'sent' and the next step stays queued for a number Meta is blocking", `step1=${st.status}, step2=${next}`)
      : held("E12", "delivery failure reflected on follow-up", `step1=${st?.status}, step2=${next}`);
  });
}

async function moduleF() {
  console.log("\n— F. Access control —");
  await t("F1", "every API route with no credentials", async () => {
    const root = path.join(process.cwd(), "app", "api"); const files = [];
    (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : e.name === "route.ts" && files.push(path.join(d, e.name)); })(root);
    const open = [], errors = []; let calls = 0;
    for (const f of files) {
      const route = "/api/" + path.relative(root, path.dirname(f)).split(path.sep).join("/").replace(/\[[^\]]+\]/g, "00000000-0000-0000-0000-000000000000");
      const methods = [...fs.readFileSync(f, "utf8").matchAll(/export (?:async function|const) (GET|POST|PATCH|PUT|DELETE)\b/g)].map((m) => m[1]);
      for (const m of methods) {
        calls++;
        const r = await api(route, m, m === "GET" ? undefined : {}, null);
        if (r.status >= 500) errors.push(`${m} ${route}→${r.status}`);
        else if (![401, 403, 307, 302, 308].includes(r.status)) open.push(`${m} ${route}→${r.status}`);
      }
    }
    open.length ? broke("F1", "routes answering without credentials", open.join("; ")) : held("F1", `${calls} route/method pairs reject anonymous callers`, errors.length ? `5xx on: ${errors.join("; ")}` : "");
    if (errors.length) broke("F1b", "anonymous requests cause 5xx", errors.join("; "));
  });
  await t("F2", "anon key against every table", async () => {
    const tables = ["leads", "conversations", "orders", "order_events", "follow_ups", "handover_events", "shopify_customers", "shopify_products", "shopify_variants", "shopify_webhook_events", "opt_out_list", "broadcast_contacts", "broadcast_groups", "broadcast_history", "broadcast_messages", "campaigns", "campaign_enrolments", "campaign_interactions", "calling_queue", "inbound_webhook_messages", "staff_alerts", "system_heartbeats", "products"];
    const leaks = [];
    for (const tb of tables) {
      const r = await sb(`/${tb}?select=*&limit=1`, { key: ANON_KEY });
      if (r.status === 200 && Array.isArray(r.body) && r.body.length) leaks.push(tb);
    }
    const w = await sb("/opt_out_list", { method: "POST", key: ANON_KEY, body: { phone_number: P(60), reason: "anon write" } });
    if (w.status < 300) leaks.push("opt_out_list(INSERT)");
    leaks.length ? broke("F2", "anon key can read/write tables", leaks.join(", ")) : held("F2", `${tables.length} tables closed to the anon key`);
  });
  await t("F3", "dashboard user's JWT straight against Supabase REST", async () => {
    const auth = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: ANON_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ email: TEST_EMAIL, password: TEST_PASSWORD }) });
    const token = (await auth.json()).access_token;
    if (!token) return skip("F3", "could not sign in test user");
    const o = await insertOrder(P(61));
    await must(await sb("/opt_out_list", { method: "POST", body: { phone_number: P(61), reason: "break test" } }), "opt-out");
    const patch = await sb(`/orders?id=eq.${o.id}`, { method: "PATCH", key: ANON_KEY, token, body: { status: "paid" } });
    const del = await sb(`/opt_out_list?phone_number=eq.${P(61)}`, { method: "DELETE", key: ANON_KEY, token });
    const paid = (await orderStatus(o.id)) === "paid", gone = !(await optedOut(P(61)));
    paid || gone ? broke("F3", "any logged-in dashboard user can bypass the app via Supabase REST", `mark order paid: ${paid ? "allowed" : "blocked"} (http ${patch.status}); delete opt-out record: ${gone ? "allowed" : "blocked"} (http ${del.status})`)
      : held("F3", "RLS blocks direct order/opt-out tampering");
  });
  await t("F5", "PostgREST filter injection via leads export search", async () => {
    const s = await ensureSession();
    const miss = await s(`/api/leads/export?search=${encodeURIComponent("zzzqqq-no-match")}`);
    const inj = await s(`/api/leads/export?search=${encodeURIComponent("zzzqqq%,id.gt.0,full_name.ilike.%zz")}`);
    const lines = (r) => (typeof r.body === "string" ? r.body.trim().split("\n").length - 1 : -1);
    lines(inj) > lines(miss) ? broke("F5", "search parameter is spliced into the PostgREST or() filter — extra conditions can be injected", `no-match search → ${lines(miss)} rows; injected search → ${lines(inj)} rows (http ${inj.status})`)
      : held("F5", "filter injection had no effect", `http ${inj.status}, rows ${lines(miss)}→${lines(inj)}`);
  });
  await t("F9", "handover API with junk phone", async () => {
    const r = await api("/api/handover", "POST", { phone: "1", take_over: true, by: "brk-test" });
    const rows = ((await sb(`/leads?phone_number=eq.1&human_takeover_by=eq.brk-test&select=id`)).body ?? []).length;
    rows ? broke("F9", "handover endpoint creates a lead row for any digit string (phone '1')", `http ${r.status}`) : held("F9", "junk phone rejected", `http ${r.status}`);
  });
}

async function moduleG() {
  console.log("\n— G. Bulk data and scale —");
  await t("G1", "broadcast to a 1,200-contact group", async () => {
    const s = await ensureSession();
    const gid = await makeGroup("g1");
    await insertContacts(gid, Array.from({ length: 1200 }, (_, i) => BULK(2000 + i)));
    const before = stub.metaSends.length;
    const r = await s("/api/broadcasts/send", "POST", { template_name: "brk_stub_template", group_id: gid, campaign_name: `brk_g1_${RUN}` }, 180_000);
    const sent = stub.metaSends.length - before;
    sent < 1200 && !r.body?.deferred
      ? broke("G1", "broadcast silently drops contacts beyond the first 1,000 and reports success", `${sent}/1200 sent; API said total_recipients=${r.body?.total_recipients}, no 'deferred' note`)
      : held("G1", "all contacts reached or deferral reported", `${sent}/1200 sent, deferred=${r.body?.deferred ?? 0}`);
  });
  await t("G2", "bulk import with non-string phone values", async () => {
    const s = await ensureSession();
    const gid = await makeGroup("g2");
    const r = await s("/api/broadcasts/contacts/bulk-import", "POST", { group_id: gid, contacts: [{ phone_number: 27799904300, contact_name: "Num" }, { phone_number: null }, { phone_number: { a: 1 } }, { phone_number: "0799904301", contact_name: "Ok" }] });
    r.status >= 500 ? broke("G2", "one non-string phone value crashes the whole import", `http ${r.status}`) : held("G2", "bad phone values skipped", `http ${r.status}, imported=${r.body?.imported}`);
  });
  await t("G4", "same number in four formats", async () => {
    const s = await ensureSession();
    const gid = await makeGroup("g4");
    await s("/api/broadcasts/contacts/bulk-import", "POST", { group_id: gid, contacts: ["0799904310", "+27 79 990 4310", "27799904310", "0027799904310"].map((p) => ({ phone_number: p, contact_name: "Fmt" })) });
    const rows = (await sb(`/broadcast_contacts?group_id=eq.${gid}&select=phone_number`)).body ?? [];
    rows.length > 1 ? broke("G4", "the same customer imported more than once under different formats", rows.map((r) => r.phone_number).join(", ")) : held("G4", "formats collapse to one contact");
  });
}

// ═════════════════════════════════════════════════════════════════════════════
async function main() {
  for (const [k, v] of Object.entries({ SUPABASE_URL, SERVICE_KEY, ANON_KEY, APP_SECRET, SHOPIFY_SECRET })) {
    if (!v) { console.error(`Missing env: ${k}`); process.exit(1); }
  }
  console.log(`=== EW Break-It Suite (${RUN}) ===`);
  // Cleanup deletes by phone prefix — refuse to run if those ranges already hold data.
  for (const tbl of ["leads", "orders", "opt_out_list", "broadcast_contacts", "follow_ups"]) {
    const r = await sb(`/${tbl}?or=(phone_number.like.27799904*,phone_number.like.2779995*)&select=phone_number&limit=1`);
    if (r.status !== 200 || r.body.length) { console.error(`Preflight: ${tbl} already has rows in the synthetic phone ranges (or query failed: ${r.status}) — aborting.`); process.exit(1); }
  }
  await new Promise((r) => stubServer.listen(STUB_PORT, "127.0.0.1", r));
  console.log(`stub on ${STUB}; starting isolated server on ${BASE_URL} …`);
  await startServer();

  // Prove the server talks to the stub before anything else runs.
  const probe = `wamid.${RUN}-probe`;
  await sendText(P(999), "probe", probe);
  if (!stub.n8nHits.some((h) => JSON.stringify(h.body).includes(probe))) throw new Error("server is not forwarding to the stub — aborting");
  if (await cronSafe()) await api("/api/follow-ups/cron"); // warm the route

  if (want("A")) await moduleA();
  if (want("B")) await moduleB();
  if (want("C")) await moduleC();
  if (want("D")) await moduleD();
  if (want("E")) await moduleE();
  if (want("F")) await moduleF();
  if (want("G")) await moduleG();
}

let exitCode = 0;
main()
  .catch((e) => { console.error("fatal:", e); exitCode = 2; })
  .finally(async () => {
    console.log("\ncleaning up …");
    await cleanup();
    const count = (s) => results.filter((r) => r.status === s).length;
    const summary = { run: RUN, broke: count("BROKE"), held: count("HELD"), skip: count("SKIP"), error: count("ERROR"), ran_at: new Date().toISOString() };
    fs.writeFileSync(path.join(process.cwd(), "tests", "ew-break-results.json"), JSON.stringify({ summary, results }, null, 2));
    console.log(`\n=== ${summary.broke} BROKE / ${summary.held} HELD / ${summary.skip} SKIP / ${summary.error} ERROR ===`);
    process.exit(exitCode);
  });
