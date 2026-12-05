#!/usr/bin/env node
/**
 * Eastern Wear — Post-Deploy Verification
 *
 * Run the MOMENT PR #13 (eastern-wear/phase1) is merged and deployed to
 * production. Verifies the new EW routes are actually serving, secrets are
 * configured, and the Shopify webhook plumbing works end-to-end — all without
 * sending WhatsApp messages or mutating real data.
 *
 * Sections:
 *   P1 route presence   — new self-auth APIs return 401/400, NOT a 307 /login
 *                         redirect (307 = still the old build)
 *   P2 Shopify webhook  — unsigned POST → 401 (secret set) vs 503 (missing);
 *                         a signed unknown-topic probe → {ok:true} + event row
 *   P3 Meta GET verify  — webhook challenge echoes with META_VERIFY_TOKEN
 *   P4 Status callback  — delivery-status POST acknowledged with 200
 *   P5 n8n order-paid   — /webhook/order-paid reachable, empty payload no-ops
 *   P6 cron auth        — follow-ups cron rejects bad secret (401)
 *   P7 cookie-gated     — /api/orders still requires a session (INFO only)
 *
 * Flags:
 *   --live            also runs APP_SECRET-authenticated checks that may have
 *                     real side effects (triggers the follow-ups cron once —
 *                     the n8n trigger does this every 30 min anyway)
 *   --target=<url>    override target (default https://dashboard.horizonafrica.co.za)
 *
 * Usage:
 *   node --env-file=.env.local tests/ew-post-deploy-check.mjs
 *   node --env-file=.env.local tests/ew-post-deploy-check.mjs --live
 */

import fs from "fs";
import path from "path";
import crypto from "crypto";

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
  }
}
loadEnvFile(path.join(process.cwd(), ".env.local"));

const args = process.argv.slice(2);
const LIVE = args.includes("--live");
const targetArg = args.find((a) => a.startsWith("--target="));
const BASE = (
  targetArg?.split("=")[1] ||
  process.env.TEST_TARGET ||
  "https://dashboard.horizonafrica.co.za"
).replace(/\/$/, "");

const ROOT = process.cwd();
const RESULTS_FILE = path.join(ROOT, "tests", "ew-post-deploy-results.json");
const results = [];
function record(status, name, detail = "") {
  results.push({ name, status, detail });
  const icon = { PASS: "✅", FAIL: "❌", WARN: "⚠️ ", INFO: "ℹ️ " }[status];
  console.log(`  ${icon} ${name}${detail ? ` — ${detail}` : ""}`);
}
const pass = (n, d) => record("PASS", n, d);
const fail = (n, d) => record("FAIL", n, d);
const warn = (n, d) => record("WARN", n, d);
const info = (n, d) => record("INFO", n, d);

const SUPA_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPA_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const supaHeaders = { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}` };

async function req(method, pathOrUrl, { headers = {}, body } = {}) {
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${BASE}${pathOrUrl}`;
  const res = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    redirect: "manual",
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, location: res.headers.get("location"), json, text: text.slice(0, 300) };
}

const isLoginRedirect = (r) => r.status === 307 && (r.location || "").includes("/login");

(async () => {
console.log(`\nEW post-deploy verification → ${BASE}${LIVE ? " (LIVE mode)" : ""}`);

// ── P1: route presence — new routes must NOT 307 to /login ──────────────────
console.log("\n— P1. Route presence (401/400 = deployed, 307 = old build) —");
// [path, method, body, note]
const ROUTES = [
  ["/api/orders/create", "POST", {}, "order creation (APP_SECRET)"],
  ["/api/orders/imported", "POST", {}, "imported orders (APP_SECRET)"],
  ["/api/handover", "POST", {}, "human takeover"],
  ["/api/broadcasts/sync-shopify", "POST", {}, "Shopify contact sync"],
  ["/api/follow-ups/cron", "POST", {}, "follow-ups cron"],
  ["/api/shopify/sync-products", "POST", {}, "product sync"],
  ["/api/shopify/sync-customers", "POST", {}, "customer sync"],
  ["/api/shopify/stock", "GET", null, "stock lookup"],
  ["/api/shopify/products", "GET", null, "product catalog"],
  ["/api/campaigns/process", "POST", {}, "campaign processor"],
];
for (const [routePath, method, body, note] of ROUTES) {
  try {
    const r = await req(method, routePath, {
      headers: { "Content-Type": "application/json" },
      body: body ?? undefined,
    });
    if (isLoginRedirect(r)) fail(`${method} ${routePath}`, "307 → /login (NOT deployed)");
    else if (r.status === 401 || r.status === 400 || r.status === 405) pass(`${method} ${routePath}`, `HTTP ${r.status} — route live (${note})`);
    else if (r.status === 503) warn(`${method} ${routePath}`, "503 — route live but a secret/config is missing");
    else if (r.status === 500) fail(`${method} ${routePath}`, `500 — ${r.text.slice(0, 120)}`);
    else pass(`${method} ${routePath}`, `HTTP ${r.status}`);
  } catch (e) { fail(`${method} ${routePath}`, e.message); }
}

// ── P2: Shopify webhook — unsigned rejects, signed probe accepted ────────────
console.log("\n— P2. Shopify webhook HMAC —");
try {
  const r = await req("POST", "/api/shopify/webhooks", {
    headers: { "Content-Type": "application/json" },
    body: {},
  });
  if (isLoginRedirect(r)) fail("unsigned webhook", "307 → /login (NOT deployed)");
  else if (r.status === 401) pass("unsigned webhook", "401 — secret configured, HMAC enforced");
  else if (r.status === 503) fail("unsigned webhook", "503 — route live but SHOPIFY_WEBHOOK_SECRET/CLIENT_SECRET missing in prod env");
  else warn("unsigned webhook", `unexpected HTTP ${r.status}`);
} catch (e) { fail("unsigned webhook", e.message); }

// Signed probe with an UNKNOWN topic: verifies HMAC + event logging while
// the topic switch no-ops (default branch). Event row cleaned up after.
{
  const secrets = [process.env.SHOPIFY_WEBHOOK_SECRET, process.env.SHOPIFY_CLIENT_SECRET].filter(Boolean);
  if (!secrets.length) {
    warn("signed webhook probe", "no SHOPIFY_* secret in env — cannot sign test payload");
  } else {
    const probeId = `post-deploy-probe-${Date.now()}`;
    const payload = JSON.stringify({ probe: true, id: probeId });
    let accepted = false;
    for (const secret of secrets) {
      const hmac = crypto.createHmac("sha256", secret).update(payload, "utf8").digest("base64");
      try {
        const r = await fetch(`${BASE}/api/shopify/webhooks`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-shopify-hmac-sha256": hmac,
            "x-shopify-topic": "test/post_deploy_probe",
            "x-shopify-webhook-id": probeId,
          },
          body: payload,
        });
        const j = await r.json().catch(() => null);
        if (r.status === 200 && j?.ok) { accepted = true; break; }
      } catch {}
    }
    if (accepted) {
      pass("signed webhook probe", "200 {ok:true} — HMAC verify + logging work");
      // confirm + clean up the logged event row
      try {
        const q = await fetch(`${SUPA_URL}/rest/v1/shopify_webhook_events?shopify_id=eq.${probeId}&select=id,processed`, { headers: supaHeaders });
        const rows = await q.json();
        if (Array.isArray(rows) && rows.length) {
          pass("webhook event logged", `event row created (processed=${rows[0].processed})`);
          await fetch(`${SUPA_URL}/rest/v1/shopify_webhook_events?shopify_id=eq.${probeId}`, { method: "DELETE", headers: supaHeaders });
        } else warn("webhook event logged", "event row not found — logging may have failed silently");
      } catch (e) { warn("event row check", e.message); }
    } else {
      fail("signed webhook probe", "rejected with all available secrets — prod secret may differ from local");
    }
  }
}

// ── P3: Meta GET webhook verification ────────────────────────────────────────
console.log("\n— P3. Meta webhook verification —");
try {
  const challenge = `probe${Date.now()}`;
  const token = process.env.META_VERIFY_TOKEN;
  if (!token) warn("Meta GET verify", "META_VERIFY_TOKEN not in env — skipped");
  else {
    const r = await fetch(
      `${BASE}/api/whatsapp-webhook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(token)}&hub.challenge=${challenge}`,
      { redirect: "manual" }
    );
    const body = await r.text();
    if (r.status === 200 && body === challenge) pass("Meta GET verify", "challenge echoed — META_VERIFY_TOKEN configured");
    else fail("Meta GET verify", `HTTP ${r.status} — token mismatch or not configured in prod`);
  }
  const bad = await fetch(
    `${BASE}/api/whatsapp-webhook?hub.mode=subscribe&hub.verify_token=definitely-wrong&hub.challenge=x`,
    { redirect: "manual" }
  );
  if (bad.status === 200) fail("bad-token rejection", "accepted a wrong verify token");
  else pass("bad-token rejection", `HTTP ${bad.status}`);
} catch (e) { fail("Meta GET verify", e.message); }

// ── P4: status-only delivery callback ───────────────────────────────────────
console.log("\n— P4. WhatsApp status callback —");
try {
  const r = await req("POST", "/api/whatsapp-webhook", {
    headers: { "Content-Type": "application/json" },
    body: {
      object: "whatsapp_business_account",
      entry: [{ id: "probe", changes: [{ field: "messages", value: {
        messaging_product: "whatsapp",
        metadata: { display_phone_number: "1", phone_number_id: "1" },
        statuses: [{ id: "wamid.probe", status: "delivered", timestamp: `${Math.floor(Date.now() / 1000)}`, recipient_id: "0" }],
      }}]}],
    },
  });
  if (r.status === 200) pass("status callback ack", "HTTP 200 — statuses acknowledged without n8n forwarding");
  else if (isLoginRedirect(r)) fail("status callback ack", "307 → /login (NOT deployed)");
  else warn("status callback ack", `HTTP ${r.status}`);
} catch (e) { fail("status callback", e.message); }

// ── P5: n8n order-paid endpoint reachable ────────────────────────────────────
console.log("\n— P5. n8n order-paid webhook —");
try {
  const n8nUrl = process.env.N8N_ORDER_PAID_URL || "https://n8n.horizonafrica.co.za/webhook/order-paid";
  const r = await req("POST", n8nUrl, {
    headers: { "Content-Type": "application/json" },
    body: { order: { phone_number: "" }, shopify_order: {} }, // empty phone → Build Messages returns [] → no sends
  });
  if (r.status === 200) pass("n8n order-paid endpoint", "reachable, empty payload no-ops safely");
  else fail("n8n order-paid endpoint", `HTTP ${r.status} — workflow down or inactive?`);
  info("N8N_ORDER_PAID_URL in prod", "cannot be read externally — verified indirectly by a real paid order");
} catch (e) { fail("n8n order-paid endpoint", e.message); }

// ── P6: cron auth — bad secret rejected; real run only with --live ──────────
console.log("\n— P6. Follow-ups cron auth —");
try {
  const r = await req("POST", "/api/follow-ups/cron", {
    headers: { "Content-Type": "application/json", Authorization: "Bearer definitely-wrong" },
    body: {},
  });
  if (r.status === 401) pass("cron bad-secret rejection", "401");
  else if (isLoginRedirect(r)) fail("cron bad-secret rejection", "307 → /login (NOT deployed)");
  else warn("cron bad-secret rejection", `HTTP ${r.status}`);

  if (LIVE && process.env.APP_SECRET) {
    const c = await req("POST", "/api/follow-ups/cron", {
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.APP_SECRET}` },
      body: {},
    });
    if (c.status === 200 && c.json) {
      const expired = c.json.orders_expired ?? "?";
      pass("cron live run", `HTTP 200 — orders_expired=${expired} (expireStaleOrders deployed)`);
    } else fail("cron live run", `HTTP ${c.status} — ${c.text.slice(0, 120)}`);
  } else {
    info("cron live run", "skipped — run with --live to fire the real cron once");
  }
} catch (e) { fail("cron checks", e.message); }

// ── P7: session-gated APIs (informational) ───────────────────────────────────
console.log("\n— P7. Session-gated APIs —");
try {
  const r = await req("GET", "/api/orders");
  if (r.status === 401 || isLoginRedirect(r)) info("GET /api/orders unauthenticated", `HTTP ${r.status} — cookie-gated as designed (needs a browser session to verify UI)`);
  else warn("GET /api/orders unauthenticated", `unexpected HTTP ${r.status} — should be gated`);
} catch (e) { warn("session-gated check", e.message); }
try {
  const r = await req("GET", "/login");
  if (r.status === 200) pass("app serving", "GET /login → 200");
  else warn("app serving", `GET /login → HTTP ${r.status}`);
} catch (e) { warn("app serving", e.message); }

// ── summary ──────────────────────────────────────────────────────────────────
const summary = {
  total: results.length,
  pass: results.filter((r) => r.status === "PASS").length,
  fail: results.filter((r) => r.status === "FAIL").length,
  warn: results.filter((r) => r.status === "WARN").length,
  info: results.filter((r) => r.status === "INFO").length,
  target: BASE,
  ran_at: new Date().toISOString(),
};
fs.writeFileSync(RESULTS_FILE, JSON.stringify({ summary, results }, null, 2));
console.log(`\n=== ${summary.pass} PASS / ${summary.fail} FAIL / ${summary.warn} WARN / ${summary.info} INFO ===`);
console.log(`Results → ${RESULTS_FILE}`);
if (summary.fail) {
  console.log("\nIf route checks show 307 → /login, the deploy did not pick up the EW build —");
  console.log("confirm Vercel deployed commit 9625e3d or later and the correct Root Directory.");
}
process.exit(summary.fail ? 1 : 0);
})();
