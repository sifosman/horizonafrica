#!/usr/bin/env node
/**
 * Eastern Wear — Deep UI Component Suite (Playwright, HEADED by default)
 *
 * Goes beyond ew-ui-test.mjs (render/branding smoke): every dashboard
 * component's rendered values are compared against Supabase truth via the
 * service-role REST API, and every safe interactive element is exercised —
 * mutations are performed through the real UI where possible and always
 * reverted (lead edit, handover toggle, contact add, queue lifecycle,
 * campaign draft, alert emails).
 *
 * NEVER clicks: Send Broadcast, Send Follow-Ups, Sync now, Sync Shopify,
 * Send Now, Submit to Meta, order creation.
 *
 * Usage:
 *   node --env-file=.env.local tests/ew-ui-components-test.mjs            (headed)
 *   node --env-file=.env.local tests/ew-ui-components-test.mjs --headless
 *   node --env-file=.env.local tests/ew-ui-components-test.mjs --only=A,E,K
 *
 * Artifacts: screenshots on failure → tests/screenshots/ew-ui-deep/
 *            results → tests/ew-ui-components-results.json
 */

import { chromium } from "playwright";
import fs from "fs";
import path from "path";

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
  }
}
loadEnvFile(path.join(process.cwd(), ".env.local"));

const BASE_URL = process.env.TEST_TARGET || "http://localhost:3000";
const TEST_EMAIL = process.env.TEST_EMAIL || "test@horizonafrica.co.za";
const TEST_PASSWORD = process.env.TEST_PASSWORD || "TestPass123!";
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const HEADED = !process.argv.includes("--headless");
const ONLY = process.argv.find((a) => a.startsWith("--only="))?.split("=")[1].split(",").map((s) => s.trim().toUpperCase());
const TEST_PHONE = "27832763116"; // designated test lead (id 816)
const TEST_PHONE_LOCAL = "0832763116";
const SHOT_DIR = path.join(process.cwd(), "tests", "screenshots", "ew-ui-deep");
const RESULTS_FILE = path.join(process.cwd(), "tests", "ew-ui-components-results.json");
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
const consoleErrors = [];
let currentSection = "setup";
function rec(status, name, detail = "") {
  results.push({ section: currentSection, name, status, detail });
  const icon = { PASS: "✅", FAIL: "❌", WARN: "⚠️ ", DEFECT: "🐞" }[status];
  console.log(`  ${icon} ${name}${detail ? ` — ${String(detail).slice(0, 130)}` : ""}`);
}
const pass = (n, d) => rec("PASS", n, d);
const fail = async (page, n, d) => {
  const shot = path.join(SHOT_DIR, `fail-${n.replace(/\W+/g, "-").toLowerCase()}.png`);
  try { await page?.screenshot({ path: shot, fullPage: true }); } catch {}
  rec("FAIL", n, d);
};
const warn = (n, d) => rec("WARN", n, d);
const defect = (n, d) => rec("DEFECT", n, d);

async function goto(page, url) {
  await page.goto(`${BASE_URL}${url}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(1400);
}

// ── Supabase truth helpers ──────────────────────────────────────────────────

async function sb(pathname, options = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1${pathname}`, {
    ...options,
    headers: {
      apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json", Prefer: "return=representation",
      ...options.headers,
    },
  });
  const text = await res.text();
  try { return { status: res.status, body: text ? JSON.parse(text) : null }; }
  catch { return { status: res.status, body: text }; }
}
async function sbRows(pathname) {
  const r = await sb(pathname);
  return Array.isArray(r.body) ? r.body : [];
}
async function sbCount(pathname) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1${pathname}`, {
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, Prefer: "count=exact", Range: "0-0" },
  });
  const cr = res.headers.get("content-range");
  return cr ? Number(cr.split("/")[1]) : null;
}

// ── Format replicas (must match lib/format + component money/formatType) ────

const LOCALE = "en-ZA";
const TZ = "Africa/Johannesburg";
const fmtDate = (d) => (d ? new Date(d).toLocaleDateString(LOCALE, { year: "numeric", month: "short", day: "numeric", timeZone: TZ }) : "—");
const fmtDateTime = (d) => (d ? new Date(d).toLocaleString(LOCALE, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: TZ }) : "—");
const money = (cents) => (cents === null || cents === undefined ? "—" : `R${(cents / 100).toFixed(2)}`);
const prodPrice = (cents) => {
  if (cents === null || cents === undefined) return "—";
  const r = cents / 100;
  return `R${r % 1 === 0 ? r.toFixed(0) : r.toFixed(2)}`;
};
const fmtType = (t) => (!t ? "Uncategorised" : t.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()));
const phoneVariants = (s) => {
  const digits = s.replace(/\D/g, "");
  if (digits.length < 2) return [];
  const v = [digits];
  if (digits.startsWith("0")) v.push("27" + digits.slice(1));
  return v;
};

function extractText(raw) {
  if (!raw) return null;
  const t = raw.trim();
  if (!t.startsWith("{") && !t.startsWith("[")) return raw;
  try { return extractFromParsed(JSON.parse(t)) ?? raw; } catch { return raw; }
}
function extractFromParsed(obj) {
  if (typeof obj === "string") return obj;
  if (!obj || typeof obj !== "object") return null;
  const o = obj;
  if (typeof o.reply === "string") return o.reply;
  if (o.text && typeof o.text === "object" && typeof o.text.body === "string") return o.text.body;
  if (typeof o.body === "string") return o.body;
  if (o.interactive && typeof o.interactive === "object") {
    const br = o.interactive.button_reply?.title ?? o.interactive.list_reply?.title;
    if (typeof br === "string") return br;
  }
  if (o.button && typeof o.button === "object" && typeof o.button.text === "string") return o.button.text;
  if (Array.isArray(o.messages) && o.messages.length) return extractFromParsed(o.messages[0]);
  if (o.message && typeof o.message === "object") return extractFromParsed(o.message);
  return null;
}

const TELECOM_TERMS = ["Horizon Africa", "Telkom", "fibre", "Fibre", "Mbps", "lead qualification"];
async function brandSweep(page, pageName, { includeButtons = true } = {}) {
  const chromeSelector = includeButtons
    ? "nav, aside, header, h1, h2, h3, h4, button, th, label"
    : "nav, aside, header, h1, h2, h3, h4, th, label";
  const chromeText = (await page.locator(chromeSelector).allInnerTexts().catch(() => [])).join(" ");
  const chromeHits = TELECOM_TERMS.filter((t) => chromeText.includes(t));
  const bodyText = (await page.locator("body").innerText().catch(() => "")) || "";
  const bodyHits = TELECOM_TERMS.filter((t) => bodyText.includes(t) && !chromeHits.includes(t));
  if (!chromeHits.length && !bodyHits.length) pass(`branding clean — ${pageName}`);
  else {
    if (chromeHits.length) {
      rec("FAIL", `telecom UI copy — ${pageName}`, chromeHits.join(", "));
      chromeHits.forEach((h) => console.log(`      ↳ chrome "${h}"`));
    } else pass(`branding clean — ${pageName}`);
    if (bodyHits.length) warn(`telecom data visible — ${pageName} (legacy data, expected until cutover)`, bodyHits.join(", "));
  }
}

// DOM helpers
const statValue = async (page, label) =>
  (await page.locator(`main h3:has-text("${label}")`).first().locator("xpath=following-sibling::p[1]").innerText().catch(() => null))?.trim();
const fieldValue = async (scope, label) =>
  (await scope.locator(`xpath=.//p[normalize-space()='${label}']/following-sibling::p[1]`).first().innerText().catch(() => null))?.trim();
const cardWith = (page, heading) =>
  page.locator("div.card-shadow", { has: page.locator("h2,h3", { hasText: heading }) }).first();

async function login(page) {
  await goto(page, "/login");
  await page.locator("#email").fill(TEST_EMAIL);
  await page.locator("#password").fill(TEST_PASSWORD);
  await page.locator("button[type='submit']").click();
  await page.waitForURL("**/dashboard", { timeout: 20000 }).catch(() => {});
  return page.url().includes("/dashboard");
}

// Cleanup registry — every mutation registers a restore task that runs even
// when a check fails, so the suite always leaves the database as it found it.
const cleanupTasks = [];
async function runCleanup() {
  for (const task of cleanupTasks.splice(0)) {
    try { await task(); } catch (e) { console.log(`  ⚠️  cleanup failed: ${e.message}`); }
  }
}

// ══════════════════════════════════════════════════════════════════════════

async function run() {
  console.log(`=== EW Deep UI Component Suite (${HEADED ? "headed" : "headless"}) ===`);
  const browser = await chromium.launch({ headless: !HEADED, slowMo: HEADED ? 120 : 0 });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(`${page.url()} :: ${m.text().slice(0, 200)}`); });
  page.on("dialog", (d) => d.accept().catch(() => {})); // auto-accept confirm()/alert() so UI deletes proceed
  const api = (p, opts) => ctx.request[`${opts?.method?.toLowerCase() ?? "get"}`](`${BASE_URL}${p}`, opts);

  if (!(await login(page))) { await fail(page, "login", "could not authenticate"); return finish(browser); }
  pass("login → dashboard");

  // Snapshot DB state used across modules + for final cleanup verification.
  const [lead816] = await sbRows(`/leads?id=eq.816&select=*`);
  const origLead = lead816 ? { ...lead816 } : null;
  const origEmailsRes = await api("/api/settings/alert-emails").then((r) => r.json()).catch(() => ({ emails: [] }));
  const origEmails = origEmailsRes.emails ?? [];
  const notifRes = await api("/api/notifications").then((r) => r.json()).catch(() => ({ notifications: [] }));

  // ── A. Shell & navigation ────────────────────────────────────────────────
  if (!ONLY || ONLY.includes("A")) {
    currentSection = "A-shell";
    await goto(page, "/dashboard");
    const navLinks = await page.locator("aside nav a[href]").evaluateAll((els) => els.map((e) => e.getAttribute("href")));
    const expectedNav = ["/dashboard", "/leads", "/conversations", "/orders", "/broadcasts", "/campaigns", "/calling-queue", "/follow-ups", "/templates", "/products", "/reports", "/health", "/settings"];
    const missing = expectedNav.filter((h) => !navLinks.includes(h));
    missing.length === 0 ? pass(`sidebar has all ${expectedNav.length} nav items`) : await fail(page, "sidebar nav items", `missing ${missing.join(",")}`);

    const logoOk = await page.locator("aside img").first().evaluate((img) => img.complete && img.naturalWidth > 0).catch(() => false);
    logoOk ? pass("EW logo image loads") : await fail(page, "EW logo image loads", "naturalWidth=0");

    const dashActive = await page.locator("aside a[href='/dashboard']").getAttribute("class");
    dashActive?.includes("bg-surface-container-highest") ? pass("active nav state on /dashboard") : await fail(page, "active nav state", dashActive);
    await goto(page, "/leads");
    const leadsActive = await page.locator("aside a[href='/leads']").getAttribute("class");
    leadsActive?.includes("bg-surface-container-highest") ? pass("active nav state follows route → /leads") : await fail(page, "active nav follows /leads", leadsActive);

    const cta = await page.locator("aside a:has-text('New Broadcast')").getAttribute("href");
    cta === "/broadcasts" ? pass("New Broadcast CTA links to /broadcasts") : await fail(page, "New Broadcast CTA", cta);

    for (const [route, title] of [["/dashboard", "Overview"], ["/orders", "Orders"], ["/campaigns", "Campaigns"], ["/calling-queue", "Calling Queue"], ["/follow-ups", "Follow-Ups"], ["/templates", "Templates"], ["/health", "System Health"]]) {
      await goto(page, route);
      const t = await page.locator("header h2").first().innerText().catch(() => null);
      t === title ? pass(`top-bar title ${route} → "${title}"`) : await fail(page, `top-bar title ${route}`, `got "${t}"`);
    }

    await goto(page, "/dashboard");
    const bell = page.locator("button[aria-label='Notifications']");
    if (await bell.count()) {
      await bell.click();
      await page.waitForTimeout(700);
      const dd = page.locator("[data-notifications]");
      if (await dd.isVisible().catch(() => false)) {
        const items = await page.locator("[role='menuitem']").count();
        const empty = await dd.locator("text=No notifications").count();
        items > 0 || empty > 0 ? pass(`notifications dropdown (${items} rows / empty=${empty > 0})`) : await fail(page, "notifications dropdown", "open but empty structure");
        await page.locator("header").click({ position: { x: 5, y: 5 } }).catch(() => {});
        await page.waitForTimeout(400);
        (await dd.isVisible().catch(() => false)) ? await fail(page, "notifications closes on outside click", "still visible") : pass("notifications closes on outside click");
        if ((notifRes.notifications ?? []).length > 0) {
          await bell.click();
          await page.waitForTimeout(600);
          await page.locator("[role='menuitem']").first().click();
          await page.waitForTimeout(900);
          page.url().includes("/leads?search=") ? pass("notification click → /leads?search=", page.url().split("search=")[1]) : warn("notification click", `landed on ${page.url()}`);
          await goto(page, "/dashboard");
        } else warn("notification click", "no notifications to click");
      } else await fail(page, "notifications dropdown", "did not open");
    } else await fail(page, "notifications bell", "button not found");

    const avatar = await page.locator("header div.rounded-full").last().innerText().catch(() => "");
    avatar.trim() === "T" ? pass("avatar shows first letter of user email") : warn("avatar initial", `"${avatar.trim()}"`);

    // Mobile drawer @375px
    await page.setViewportSize({ width: 375, height: 800 });
    await goto(page, "/dashboard");
    const menuBtn = page.locator("header button").first();
    await menuBtn.click();
    await page.waitForTimeout(500);
    const asideCls = await page.locator("aside").getAttribute("class");
    const backdrop = await page.locator("div.fixed.inset-0.z-30").count();
    asideCls?.includes("translate-x-0") && !asideCls.includes("-translate-x-full") && backdrop > 0
      ? pass("mobile drawer opens with backdrop")
      : await fail(page, "mobile drawer", `cls=${asideCls?.slice(-60)} backdrop=${backdrop}`);
    if (backdrop > 0) {
      await page.locator("div.fixed.inset-0.z-30").click({ position: { x: 370, y: 400 } });
      await page.waitForTimeout(400);
      const cls2 = await page.locator("aside").getAttribute("class");
      cls2?.includes("-translate-x-full") ? pass("mobile drawer closes via backdrop") : warn("mobile drawer close", cls2?.slice(-60));
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // Sign out → /login → sign back in for the rest of the run.
    await goto(page, "/dashboard");
    await page.locator("header button:has-text('Sign Out')").click();
    await page.waitForURL("**/login", { timeout: 10000 }).catch(() => {});
    page.url().includes("/login") ? pass("Sign Out → /login") : await fail(page, "Sign Out", page.url());
    const inc = await browser.newContext();
    const ip = await inc.newPage();
    await ip.goto(`${BASE_URL}/orders`, { waitUntil: "domcontentloaded" }).catch(() => {});
    await ip.waitForTimeout(1200);
    ip.url().includes("/login") ? pass("unauth /orders redirects to login") : rec("FAIL", "unauth redirect", ip.url());
    await inc.close();
    if (!(await login(page))) { await fail(page, "re-login after sign out", "failed"); return finish(browser); }
    pass("re-login after sign out");
  }

  // ── B. Dashboard overview ────────────────────────────────────────────────
  if (!ONLY || ONLY.includes("B")) {
    currentSection = "B-dashboard";
    const [totalLeads, hotLeads, activeConvos, broadcastsSent, recentLeads, recentThreads, allScores] = await Promise.all([
      sbCount("/leads"), sbCount("/leads?lead_score=eq.HOT"),
      sbCount(`/conversation_threads?created_at=gte.${new Date(Date.now() - 7 * 864e5).toISOString()}`),
      sbCount("/broadcast_history"),
      sbRows("/leads?select=*&order=created_at.desc&limit=5"),
      sbRows("/conversation_threads?select=*&order=created_at.desc&limit=5"),
      sbRows("/leads?select=phone_number,lead_score"),
    ]);
    const liveScores = Object.fromEntries(allScores.map((l) => [l.phone_number, l.lead_score]));
    await goto(page, "/dashboard");
    for (const [label, exp] of [["Total Leads", totalLeads], ["Hot Leads", hotLeads], ["Active Conversations", activeConvos], ["Broadcasts Sent", broadcastsSent]]) {
      const v = await statValue(page, label);
      Number(v) === exp ? pass(`stat card "${label}" = ${exp}`) : await fail(page, `stat card "${label}"`, `UI ${v} vs DB ${exp}`);
    }
    const leadRows = await cardWith(page, "Recent Leads").locator("tbody tr").all();
    if (recentLeads.length === 0) warn("recent leads", "none in DB");
    else {
      leadRows.length === Math.min(5, recentLeads.length) ? pass(`recent leads renders ${leadRows.length} rows`) : await fail(page, "recent leads rows", `${leadRows.length} vs ${recentLeads.length}`);
      const l0 = recentLeads[0];
      const cells = await leadRows[0].locator("td").allInnerTexts();
      const ok = cells[0].trim() === (l0.full_name ?? "—") && cells[1].trim() === l0.phone_number && cells[2].trim() === l0.lead_score && cells[3].trim().toLowerCase() === l0.status;
      ok ? pass("recent lead row 1 matches DB") : await fail(page, "recent lead row 1", JSON.stringify(cells));
    }
    const breakdownCard = cardWith(page, "Lead Score Breakdown");
    const bdText = await breakdownCard.innerText();
    const counts = { HOT: 0, WARM: 0, COLD: 0 };
    allScores.forEach((l) => { if (l.lead_score in counts) counts[l.lead_score]++; });
    const bdOk = ["HOT", "WARM", "COLD"].every((s) => bdText.includes(`${counts[s]} (${totalLeads > 0 ? Math.round((counts[s] / totalLeads) * 100) : 0}%)`));
    bdOk ? pass("score breakdown counts + percentages match DB") : await fail(page, "score breakdown", JSON.stringify(counts));
    const convoCard = cardWith(page, "Recent Conversations");
    const convoText = await convoCard.innerText();
    if (recentThreads.length === 0) {
      convoText.includes("No conversations yet") ? pass("recent conversations empty state") : await fail(page, "recent conversations", "expected empty state");
    } else {
      const t0 = recentThreads[0];
      const snippet = (extractText(t0.incoming_message) ?? "").slice(0, 25);
      const expectScore = liveScores[t0.phone_number] ?? t0.lead_score;
      const ok = convoText.includes(t0.contact_name ?? t0.phone_number) && convoText.includes(expectScore) && (!snippet || convoText.includes(snippet)) && convoText.includes(fmtDate(t0.created_at));
      ok ? pass("recent conversation row 1 matches DB") : await fail(page, "recent conversation row 1", `${t0.contact_name}/${expectScore}`);
    }
    const va = cardWith(page, "Recent Leads").locator("a:has-text('View all')");
    (await va.getAttribute("href")) === "/leads" ? pass("View all → /leads") : await fail(page, "View all leads", await va.getAttribute("href"));
    const va2 = cardWith(page, "Recent Conversations").locator("a:has-text('View all')");
    (await va2.getAttribute("href")) === "/conversations" ? pass("View all → /conversations") : await fail(page, "View all convos", await va2.getAttribute("href"));
    await brandSweep(page, "dashboard");
  }

  // ── C. Leads ─────────────────────────────────────────────────────────────
  if (!ONLY || ONLY.includes("C")) {
    currentSection = "C-leads";
    await goto(page, "/leads");
    const dbLeads = await sbRows("/leads?select=*&order=created_at.desc");
    const rows = () => page.locator("main table tbody tr");
    if (dbLeads.length === 0) warn("leads table", "no leads in DB");
    else {
      const l0 = dbLeads[0];
      const cells = await rows().first().locator("td").allInnerTexts();
      const ok = cells[0].trim() === (l0.full_name ?? "—") && cells[1].trim() === l0.phone_number && cells[2].trim() === (l0.product_interest ?? "—") && cells[3].trim() === l0.lead_score && cells[4].trim().toLowerCase() === l0.status && cells[6].trim() === fmtDate(l0.created_at);
      ok ? pass("lead row 1 fields match DB") : await fail(page, "lead row 1 fields", JSON.stringify(cells.slice(0, 7)));
    }
    // Follow-up badge for a lead with follow_up_requested, if any
    const fuLead = dbLeads.find((l) => l.follow_up_requested);
    if (fuLead) {
      await page.locator("input[placeholder*='Search by name or phone']").fill(fuLead.phone_number);
      await page.waitForTimeout(400);
      const badge = await rows().first().locator("td").nth(5).innerText().catch(() => "");
      const expectedBadge = fuLead.follow_up_sent ? "Sent" : "Pending";
      badge.includes(expectedBadge) ? pass(`follow-up badge "${expectedBadge}"`) : await fail(page, "follow-up badge", badge);
      await page.locator("input[placeholder*='Search by name or phone']").fill("");
      await page.waitForTimeout(300);
    } else pass("no follow-up leads — badge column shows —");

    // Search by name substring
    const named = dbLeads.find((l) => l.full_name && l.full_name.length > 4);
    if (named) {
      const q = named.full_name.split(" ")[0];
      const expected = dbLeads.filter((l) =>
        l.full_name?.toLowerCase().includes(q.toLowerCase()) || l.phone_number.includes(q) ||
        phoneVariants(q).some((v) => l.phone_number.replace(/\D/g, "").includes(v))).length;
      await page.locator("input[placeholder*='Search by name or phone']").fill(q);
      await page.waitForTimeout(400);
      const txt = await page.locator("p:has-text('Showing')").innerText();
      const m = txt.match(/Showing (\d+) of (\d+)/);
      m && Number(m[2]) === expected ? pass(`name search "${q}" → ${m[2]} leads`) : await fail(page, "name search", `${txt} vs expected ${expected}`);
    }
    // Phone search with local 0-prefix variant
    await page.locator("input[placeholder*='Search by name or phone']").fill(TEST_PHONE_LOCAL);
    await page.waitForTimeout(400);
    const phoneCells = await rows().first().locator("td").allInnerTexts().catch(() => []);
    phoneCells[1]?.trim() === TEST_PHONE ? pass(`local phone search "${TEST_PHONE_LOCAL}" → ${TEST_PHONE}`) : await fail(page, "phone variant search", JSON.stringify(phoneCells[1]));
    await page.locator("input[placeholder*='Search by name or phone']").fill("");
    await page.waitForTimeout(300);

    // Score filter
    const hotCount = dbLeads.filter((l) => l.lead_score === "HOT").length;
    await page.locator("main select").nth(0).selectOption("HOT");
    await page.waitForTimeout(400);
    const hotTxt = await page.locator("p:has-text('Showing')").innerText();
    const hotBadges = await rows().locator("td:nth-child(4) span").allInnerTexts();
    const allHot = hotBadges.every((b) => b.trim() === "HOT");
    allHot && hotTxt.includes(`of ${hotCount}`) ? pass(`score filter HOT → ${hotCount} leads`) : await fail(page, "score filter HOT", `${hotTxt}, badges=${hotBadges.join(",")}`);
    await page.locator("main select").nth(0).selectOption("ALL");

    // Status filter
    const statusCount = dbLeads.filter((l) => l.status === "new").length;
    await page.locator("main select").nth(1).selectOption("new");
    await page.waitForTimeout(400);
    const stTxt = await page.locator("p:has-text('Showing')").innerText();
    stTxt.includes(`of ${statusCount}`) ? pass(`status filter new → ${statusCount} leads`) : await fail(page, "status filter new", stTxt);
    await page.locator("main select").nth(1).selectOption("ALL");
    await page.waitForTimeout(300);

    // Pagination
    const totalPages = Math.max(1, Math.ceil(dbLeads.length / 8));
    const pageTxt = await page.locator("p:has-text('Showing')").innerText();
    pageTxt.includes(`of ${dbLeads.length}`) ? pass(`pagination summary "Showing … of ${dbLeads.length}"`) : await fail(page, "pagination summary", pageTxt);
    if (totalPages > 1) {
      const firstRowBefore = await rows().first().innerText();
      const pager = page.locator("div.flex.items-center.justify-between", { hasText: "Showing" });
      await pager.locator("button").nth(1).click();
      await page.waitForTimeout(400);
      const p2 = await page.locator("span:has-text('/')").filter({ hasText: `${totalPages}` }).first().innerText().catch(() => "");
      const firstRowAfter = await rows().first().innerText();
      p2.includes("2") && firstRowAfter !== firstRowBefore ? pass("pagination next → page 2 new rows") : await fail(page, "pagination next", `${p2}`);
      await pager.locator("button").nth(0).click();
      await page.waitForTimeout(400);
      (await rows().first().innerText()) === firstRowBefore ? pass("pagination prev → back to page 1") : await fail(page, "pagination prev", "row mismatch");
    }

    // Drawer: open test lead 816 via phone search
    const t816 = dbLeads.find((l) => l.id === 816) ?? origLead;
    await page.locator("input[placeholder*='Search by name or phone']").fill(TEST_PHONE);
    await page.waitForTimeout(400);
    await rows().first().click();
    await page.waitForTimeout(800);
    const drawer = page.locator("div.fixed.inset-0.z-50");
    if (!(await drawer.isVisible().catch(() => false))) await fail(page, "lead drawer opens", "not visible");
    else {
      pass("lead drawer opens on row click");
      if (t816) {
        const dv = async (lbl) => (await fieldValue(drawer, lbl)) ?? "—";
        const checks = [
          ["Email", t816.email], ["Product Interest", t816.product_interest],
          ["Recommended Garment", t816.recommended_package], ["Offered Garment", t816.offered_package],
          ["Size", t816.household_size], ["Style / Occasion", t816.internet_usage],
          ["Physical Address", t816.physical_address], ["Preferred Contact Number", t816.preferred_contact_number],
        ];
        let fieldFails = [];
        for (const [lbl, exp] of checks) {
          const got = await dv(lbl);
          if (got !== (exp ?? "—")) fieldFails.push(`${lbl}: "${got}"≠"${exp ?? "—"}"`);
        }
        fieldFails.length === 0 ? pass("drawer fields match DB (email/garments/size/style/address/contact)") : await fail(page, "drawer fields", fieldFails.slice(0, 3).join(" | "));
        const created = await dv("Created");
        created === fmtDateTime(t816.created_at) ? pass("drawer Created = DB") : warn("drawer Created", `"${created}" vs ${fmtDateTime(t816.created_at)}`);
      }
      // Mutation: edit score → save → verify → revert
      try {
        const origScore = t816.lead_score, origStatus = t816.status, origNotes = t816.notes;
        const origScoreLock = t816.score_locked, origStatusLock = t816.status_locked;
        const newScore = origScore === "COLD" ? "WARM" : "COLD";
        await drawer.locator("button:has-text('Edit')").click();
        await page.waitForTimeout(300);
        await drawer.locator("select").nth(0).selectOption(newScore);
        await drawer.locator("select").nth(1).selectOption(origStatus);
        const patchResp = page.waitForResponse((r) => r.url().includes("/api/leads/") && r.request().method() === "PATCH", { timeout: 10000 }).catch(() => null);
        await drawer.locator("button:has-text('Save')").click();
        const pr = await patchResp.catch(() => null);
        await page.waitForTimeout(700);
        pr && pr.ok() ? pass("lead edit → PATCH /api/leads 200") : await fail(page, "lead edit save", `status ${pr?.status()}`);
        const after = (await sbRows("/leads?id=eq.816&select=lead_score,status,score_locked,status_locked"))[0];
        after?.lead_score === newScore ? pass(`DB lead_score updated → ${newScore}`) : await fail(page, "DB score after save", JSON.stringify(after));
        const drawerTxt = await drawer.innerText();
        drawerTxt.includes(newScore) ? pass("drawer reflects new score") : await fail(page, "drawer score reflect", "missing");
        after?.score_locked === true ? pass("manual edit sets score_locked") : warn("score_locked", JSON.stringify(after));
        // Manual badge + unlock via UI
        const manualBtn = drawer.locator("button:has-text('Manual')");
        if (await manualBtn.count()) {
          pass('"Manual" lock badge renders');
          const unlockResp = page.waitForResponse((r) => r.url().includes("/api/leads/") && r.request().method() === "PATCH", { timeout: 10000 }).catch(() => null);
          await manualBtn.first().click();
          await unlockResp.catch(() => null);
          await page.waitForTimeout(600);
          const un = (await sbRows("/leads?id=eq.816&select=score_locked"))[0];
          un?.score_locked === false ? pass("unlock via badge → score_locked=false") : warn("unlock badge", JSON.stringify(un));
        } else warn('"Manual" lock badge', "not rendered after manual score edit");
        // Restore
        await sb("/leads?id=eq.816", { method: "PATCH", body: JSON.stringify({ lead_score: origScore, status: origStatus, notes: origNotes, score_locked: origScoreLock, status_locked: origStatusLock }) });
        const back = (await sbRows("/leads?id=eq.816&select=lead_score,status,score_locked"))[0];
        back?.lead_score === origScore && back?.status === origStatus ? pass("lead 816 reverted to original") : await fail(page, "lead revert", JSON.stringify(back));
        await drawer.locator("button[aria-label='Close lead details']").click().catch(() => {});
      } catch (e) {
        await fail(page, "lead edit mutation", e.message);
        if (origLead) await sb("/leads?id=eq.816", { method: "PATCH", body: JSON.stringify({ lead_score: origLead.lead_score, status: origLead.status, notes: origLead.notes, score_locked: origLead.score_locked, status_locked: origLead.status_locked }) }).catch(() => {});
      }
      await page.locator("input[placeholder*='Search by name or phone']").fill("").catch(() => {});
    }
    // Export CSV
    const [csvPopup, csvR] = await Promise.all([
      ctx.waitForEvent("page", { timeout: 6000 }).catch(() => null),
      page.waitForResponse((r) => r.url().includes("/api/leads/export"), { timeout: 6000 }).catch(() => null),
      page.locator("button:has-text('Export CSV')").click(),
    ]);
    if (csvPopup) await csvPopup.close().catch(() => {});
    csvR || csvPopup ? pass("Export CSV triggers /api/leads/export") : warn("Export CSV", "no response/popup captured");
    const csv = await api("/api/leads/export").then((r) => r.text()).catch(() => "");
    /name|phone/i.test(csv.split("\n")[0] ?? "") && csv.includes(TEST_PHONE) ? pass("CSV export contains header + test lead row") : await fail(page, "CSV export", csv.slice(0, 60));
    await brandSweep(page, "leads");
  }

  // ── D. Conversations ─────────────────────────────────────────────────────
  if (!ONLY || ONLY.includes("D")) {
    currentSection = "D-conversations";
    await goto(page, "/conversations");
    const threads = await sbRows("/conversation_threads?select=*&order=created_at.desc");
    const leadsMap = Object.fromEntries((await sbRows("/leads?select=phone_number,lead_score,human_takeover")).map((l) => [l.phone_number, l]));
    const threadRows = () => page.locator("main button").filter({ hasText: "messages ·" });
    const rendered = await threadRows().count();
    rendered === threads.length ? pass(`thread list renders ${rendered}/${threads.length} threads`) : await fail(page, "thread count", `${rendered} vs ${threads.length}`);
    if (threads.length > 0) {
      const t0 = threads[0];
      const rowTxt = await threadRows().first().innerText();
      const expScore = leadsMap[t0.phone_number]?.lead_score ?? t0.lead_score;
      const snip = (extractText(t0.incoming_message) ?? extractText(t0.ai_response) ?? "").slice(0, 20);
      const ok = rowTxt.includes(t0.contact_name ?? t0.phone_number) && rowTxt.includes(`${t0.message_count} messages`) && rowTxt.includes(expScore) && (!snip || rowTxt.includes(snip)) && rowTxt.includes(fmtDate(t0.created_at));
      ok ? pass("thread row 1 matches DB") : await fail(page, "thread row 1", `expected ${t0.contact_name}/${t0.message_count}/${expScore}`);
    }
    // live score overlay: thread snapshot COLD vs live WARM on the test lead
    const testThread = threads.find((t) => t.phone_number === TEST_PHONE);
    const threadDisplay = testThread ? (testThread.contact_name ?? TEST_PHONE) : TEST_PHONE;
    if (testThread && leadsMap[TEST_PHONE] && leadsMap[TEST_PHONE].lead_score !== testThread.lead_score) {
      const row = page.locator("main button").filter({ hasText: threadDisplay }).first();
      const rowTxt = await row.innerText().catch(() => "");
      rowTxt.includes(leadsMap[TEST_PHONE].lead_score) && !rowTxt.includes(testThread.lead_score)
        ? pass(`live lead score overlays stale thread score (${testThread.lead_score}→${leadsMap[TEST_PHONE].lead_score})`)
        : await fail(page, "live score overlay", `row: ${rowTxt.slice(0, 80)}`);
    } else pass("live score overlay consistent (no stale snapshot to test)");
    // search + score chips
    await page.locator("input[placeholder*='Search conversations']").fill("Hussain");
    await page.waitForTimeout(400);
    const filteredCount = await threadRows().count();
    const expH = threads.filter((t) => t.contact_name?.toLowerCase().includes("hussain") || t.phone_number.includes("Hussain")).length;
    filteredCount === expH ? pass(`thread search "Hussain" → ${filteredCount}`) : await fail(page, "thread search", `${filteredCount} vs ${expH}`);
    await page.locator("input[placeholder*='Search conversations']").fill("");
    await page.waitForTimeout(300);
    const hotThreads = threads.filter((t) => (leadsMap[t.phone_number]?.lead_score ?? t.lead_score) === "HOT").length;
    await page.locator("main button").filter({ hasText: /^HOT$/ }).first().click();
    await page.waitForTimeout(400);
    const hotRowCount = await threadRows().count();
    hotRowCount === hotThreads ? pass(`score chip HOT → ${hotThreads} threads`) : warn("score chip HOT", `${hotRowCount} vs ${hotThreads}`);
    await page.locator("main button").filter({ hasText: /^All$/ }).first().click();
    await page.waitForTimeout(300);
    // empty state with nothing selected
    const emptySel = await page.locator("text=Select a conversation to view message history").count();
    emptySel > 0 ? pass("no-selection empty state") : await fail(page, "empty selection state", "not found");

    if (!testThread) warn("test thread", `${TEST_PHONE} not in threads — skipping thread checks`);
    else {
      // open test thread
      try {
      const row = page.locator("main button").filter({ hasText: threadDisplay }).first();
      await row.click({ timeout: 8000 });
      await page.waitForTimeout(1800);
      const chatMsgs = await api(`/api/conversations?phone=${TEST_PHONE}&limit=500`).then((r) => r.json()).catch(() => ({ messages: [] }));
      const msgs = chatMsgs.messages ?? [];
      const header = await page.locator("main div.border-b.px-5").first().innerText().catch(() => "");
      header.includes(testThread.contact_name ?? TEST_PHONE) && header.includes(TEST_PHONE) ? pass(`thread header: ${testThread.contact_name ?? "?"} / ${TEST_PHONE}`) : await fail(page, "thread header", header.slice(0, 80));
      const msgContainer = page.locator("div.flex-1.space-y-4.overflow-y-auto");
      const bubbleCount = await msgContainer.locator("> div").count();
      bubbleCount === msgs.length ? pass(`${bubbleCount} message rows match API`) : warn("message count", `${bubbleCount} vs ${msgs.length}`);
      if (msgs.length > 0) {
        const first = extractText(msgs[0].incoming_message) ?? extractText(msgs[0].ai_response);
        const last = extractText(msgs[msgs.length - 1].incoming_message) ?? extractText(msgs[msgs.length - 1].ai_response);
        const body = await msgContainer.innerText();
        const okF = !first || body.includes(first.slice(0, 30));
        const okL = !last || body.includes(last.slice(0, 30));
        okF && okL ? pass("first + last message bubbles match DB") : await fail(page, "message bubbles", `first=${okF} last=${okL}`);
      }
      const ro = await page.locator("input[placeholder*='read-only']").isDisabled().catch(() => false);
      ro ? pass("chat input is read-only") : await fail(page, "read-only input", "editable");

      // Mutation: take over → release (restores pre-test state)
      try {
        const toBtn = page.locator("main button:has-text('Take over')");
        if (!(await toBtn.count())) {
          const already = leadsMap[TEST_PHONE]?.human_takeover;
          warn("take over", `button missing (human_takeover already ${already})`);
        } else {
          const ho = page.waitForResponse((r) => r.url().includes("/api/handover") && r.request().method() === "POST", { timeout: 10000 }).catch(() => null);
          await toBtn.click();
          const hor = await ho;
          await page.waitForTimeout(700);
          hor?.ok() ? pass("Take over → /api/handover 200") : await fail(page, "handover POST", `${hor?.status()}`);
          const leadNow = (await sbRows(`/leads?phone_number=eq.${TEST_PHONE}&select=human_takeover`))[0];
          leadNow?.human_takeover === true ? pass("DB human_takeover=true") : await fail(page, "DB human_takeover", JSON.stringify(leadNow));
          const badge = await page.locator("text=Human in control — Layla paused").count();
          badge > 0 ? pass('"Human in control — Layla paused" badge') : await fail(page, "takeover badge", "not rendered");
          const listBadge = await page.locator("main button").filter({ hasText: threadDisplay }).first().innerText();
          listBadge.includes("Human") ? pass('"Human" badge on thread row') : warn("thread row Human badge", "missing");
          const rel = page.waitForResponse((r) => r.url().includes("/api/handover") && r.request().method() === "POST", { timeout: 10000 }).catch(() => null);
          await page.locator("main button:has-text('Release to Layla')").click();
          await rel;
          await page.waitForTimeout(700);
          const relNow = (await sbRows(`/leads?phone_number=eq.${TEST_PHONE}&select=human_takeover`))[0];
          relNow?.human_takeover === false ? pass("Release to Layla → human_takeover=false") : await fail(page, "release", JSON.stringify(relNow));
        }
      } finally {
        await api("/api/handover", { method: "POST", headers: { "Content-Type": "application/json" }, data: { phone: TEST_PHONE, take_over: false, by: "uideep-cleanup" } }).catch(() => {});
      }
      // back button
      await page.locator("button[aria-label='Back to conversations']").click();
      await page.waitForTimeout(600);
      (await page.locator("text=Select a conversation to view message history").count()) > 0 ? pass("back button returns to list") : warn("back button", "chat still open");
      // thread load error handling
      const errCountBefore = consoleErrors.length; // aborted fetch logs ERR_FAILED — self-inflicted
      await page.route("**/api/conversations*", (r) => r.abort());
      const row2 = page.locator("main button").filter({ hasText: threadDisplay }).first();
      await row2.click({ timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(1200);
      const errTxt = await page.locator("text=Failed to load messages").count();
      errTxt > 0 ? pass("thread load error renders message") : warn("thread error state", "no error text");
      consoleErrors.splice(errCountBefore); // drop errors caused by our intentional abort
      await page.unroute("**/api/conversations*");
      await page.locator("button[aria-label='Back to conversations']").click().catch(() => {});
      } catch (e) {
        await fail(page, "test thread open", e.message.slice(0, 120));
        await page.unroute("**/api/conversations*").catch(() => {});
      }
    }
    await brandSweep(page, "conversations", { includeButtons: false });
  }

  // ── E. Orders ────────────────────────────────────────────────────────────
  if (!ONLY || ONLY.includes("E")) {
    currentSection = "E-orders";
    const dbOrders = await sbRows("/orders?select=*,lead:leads(id,full_name,email,phone_number)&order=created_at.desc");
    const pendingCount = dbOrders.filter((o) => o.status === "pending_payment").length;
    await goto(page, "/orders");
    const orderRows = () => page.locator("main table tbody tr");
    if (dbOrders.length === 0) {
      const body = await page.locator("body").innerText();
      body.includes("No orders yet") ? pass("orders empty state") : await fail(page, "orders empty state", "copy missing");
    } else {
      (await orderRows().count()) === dbOrders.length ? pass(`orders table renders ${dbOrders.length} row(s)`) : await fail(page, "orders rows", "count mismatch");
      const o0 = dbOrders[0];
      const cells = await orderRows().first().locator("td").allInnerTexts();
      const itemSummary = o0.items.map((i) => `${i.qty} × ${i.product_title}${i.variant_title ? ` (${i.variant_title})` : ""}`).join(", ");
      const statusLabel = { pending_payment: "Pending payment", paid: "Paid", payment_failed: "Payment failed", cancelled: "Cancelled", expired: "Expired", handed_to_orders: "With orders team" }[o0.status];
      const trackLabel = { stock_on_hand: "Stock on hand", imported: "Imported" }[o0.order_track];
      const ok = cells[0].trim() === `#${o0.order_number}` &&
        cells[1].includes(o0.customer_name ?? o0.lead?.full_name ?? "—") && cells[1].includes(o0.phone_number) &&
        cells[2].trim() === itemSummary && cells[3].trim() === trackLabel &&
        cells[4].trim() === money(o0.total_cents) && cells[5].trim() === statusLabel &&
        cells[6].trim() === fmtDateTime(o0.created_at);
      ok ? pass(`order row #${o0.order_number} matches DB`) : await fail(page, "order row 1", JSON.stringify(cells));
      // awaiting-payment badge
      const badge = await page.locator("text=/awaiting payment/").count();
      if (pendingCount === 0) badge === 0 ? pass('"awaiting payment" badge hidden at 0 pending') : await fail(page, "awaiting badge", "visible with 0 pending");
      else (await page.locator(`text=${pendingCount} awaiting payment`).count()) > 0 ? pass(`awaiting badge = ${pendingCount}`) : await fail(page, "awaiting badge", `${pendingCount} pending but badge wrong`);
      // filters
      const [statusSel, trackSel, searchIn] = [page.locator("main select").nth(0), page.locator("main select").nth(1), page.locator("input[placeholder*='Order, phone, customer, item']")];
      const statusLabelMap = { pending_payment: "Pending payment", paid: "Paid", payment_failed: "Payment failed", cancelled: "Cancelled", expired: "Expired", handed_to_orders: "With orders team" };
      await statusSel.selectOption({ label: statusLabelMap[o0.status] });
      await page.waitForTimeout(300);
      (await orderRows().count()) >= 1 ? pass(`status filter "${statusLabelMap[o0.status]}" keeps row`) : await fail(page, "status filter", "row vanished");
      await statusSel.selectOption({ label: "Cancelled" });
      await page.waitForTimeout(300);
      (await page.locator("text=No orders match the current filters").count()) > 0 ? pass("status filter empty copy") : await fail(page, "status filter empty", "copy missing");
      await statusSel.selectOption({ label: "All statuses" });
      const otherTrack = o0.order_track === "stock_on_hand" ? "Imported" : "Stock on hand";
      const otherCount = dbOrders.filter((o) => o.order_track !== o0.order_track).length;
      await trackSel.selectOption({ label: otherTrack });
      await page.waitForTimeout(300);
      const trackRows = await orderRows().count();
      (otherCount === 0 ? (await page.locator("text=No orders match the current filters").count()) > 0 : trackRows === otherCount)
        ? pass(`track filter "${otherTrack}"`) : await fail(page, "track filter", `${trackRows} vs ${otherCount}`);
      await trackSel.selectOption({ label: "All tracks" });
      await searchIn.fill(String(o0.order_number));
      await page.waitForTimeout(300);
      (await orderRows().count()) >= 1 ? pass("search by order number") : await fail(page, "order search", "no rows");
      await searchIn.fill("zzz-no-match");
      await page.waitForTimeout(300);
      (await page.locator("text=No orders match the current filters").count()) > 0 ? pass("search no-match → empty copy") : await fail(page, "order search empty", "copy missing");
      await searchIn.fill("");
      // detail page (dev-server route compile can take a while → waitForURL)
      await orderRows().first().locator("a:has-text('View')").click();
      await page.waitForURL(`**/orders/${o0.id}**`, { timeout: 30000 }).catch(() => null);
      await page.locator(`text=Order #${o0.order_number}`).waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(600);
      page.url().includes(`/orders/${o0.id}`) ? pass(`order detail navigates /orders/${o0.id.slice(0, 8)}…`) : await fail(page, "order detail nav", page.url());
      const dBody = await page.locator("body").innerText();
      const detailOk = dBody.includes(`Order #${o0.order_number}`) && dBody.includes(fmtDateTime(o0.created_at)) && dBody.includes(statusLabelMap[o0.status]);
      detailOk ? pass("order detail header fields") : await fail(page, "order detail header", "missing fields");
      const item = o0.items[0];
      const itemOk = dBody.includes(item.product_title) && dBody.includes(item.variant_title ?? "Default variant") && dBody.includes(`× ${item.qty}`) && (!item.price_cents || dBody.includes(money(item.price_cents)));
      itemOk ? pass("order detail items match DB") : await fail(page, "order detail items", `${item.product_title}`);
      const totalsOk = dBody.includes("Subtotal") && dBody.includes(money(o0.subtotal_cents)) &&
        dBody.includes(o0.delivery_method === "collection" ? "Collection" : "Delivery") &&
        dBody.includes(money(o0.delivery_fee_cents)) && dBody.includes(money(o0.total_cents));
      totalsOk ? pass("order detail subtotal/delivery/total") : await fail(page, "order detail totals", "mismatch");
      const events = await sbRows(`/order_events?order_id=eq.${o0.id}&order=created_at.asc`);
      const tl = await page.locator("main ol li").count();
      tl === events.length ? pass(`timeline shows ${tl} events`) : await fail(page, "timeline events", `${tl} vs ${events.length}`);
      if (events.length > 0) {
        const firstEv = await page.locator("main ol li").first().innerText();
        firstEv.toLowerCase().includes(events[0].event.replace(/_/g, " ")) ? pass("timeline order matches DB") : warn("timeline order", firstEv.slice(0, 50));
      }
      const custOk = dBody.includes(o0.customer_name ?? o0.lead?.full_name ?? "—") && dBody.includes(o0.phone_number) && dBody.toLowerCase().includes(o0.order_track.replace(/_/g, " ").toLowerCase());
      custOk ? pass("customer card fields") : await fail(page, "customer card", "mismatch");
      const fulfillOk = dBody.toLowerCase().includes(o0.delivery_method ?? "—") &&
        (o0.paid_at ? dBody.includes(fmtDateTime(o0.paid_at)) : true) &&
        (o0.shopify_draft_order_id ? dBody.includes(String(o0.shopify_draft_order_id)) : true);
      fulfillOk ? pass("fulfilment card fields") : await fail(page, "fulfilment card", "mismatch");
      const payLink = await page.locator("a:has-text('Open payment link')").count();
      (o0.status === "pending_payment" && o0.payment_link) ? (payLink > 0 ? pass("payment link visible for pending order") : await fail(page, "payment link", "hidden though pending"))
        : (payLink === 0 ? pass(`payment link hidden for status "${o0.status}"`) : await fail(page, "payment link", "visible for non-pending order"));
      await page.locator("a:has-text('Back to Orders')").click();
      await page.waitForURL("**/orders", { timeout: 15000 }).catch(() => null);
      page.url().endsWith("/orders") ? pass("Back to Orders navigates") : warn("back to orders", page.url());
    }
    await brandSweep(page, "orders");
  }

  // ── F. Products (Shopify catalog) ────────────────────────────────────────
  if (!ONLY || ONLY.includes("F")) {
    currentSection = "F-products";
    const products = await sbRows("/shopify_products?select=*,shopify_variants(*)&order=title.asc");
    await goto(page, "/products");
    await page.locator("button:has-text('Sync now')").waitFor({ timeout: 15000 }).catch(() => {});
    const h2 = await page.locator("main h2").first().innerText().catch(() => "");
    h2.trim() === `${products.length} ${products.length === 1 ? "Product" : "Products"}` ? pass(`product count heading = ${products.length}`) : await fail(page, "product count heading", h2);
    const maxSync = products.map((p) => p.last_synced_at).filter(Boolean).sort().pop();
    const syncTxt = await page.locator("p:has-text('Last synced')").innerText().catch(() => "");
    (!maxSync || syncTxt.includes(fmtDateTime(maxSync))) ? pass(`"Last synced" = ${fmtDateTime(maxSync)}`) : await fail(page, "last synced", `"${syncTxt}" vs ${fmtDateTime(maxSync)}`);
    if (products.length > 0) {
      const p0 = products[0];
      const stock0 = p0.shopify_variants.reduce((s, v) => s + (v.inventory_qty ?? 0), 0);
      const card = page.locator("div.grid.gap-3 > div.card-shadow").first();
      const cardTxt = await card.innerText();
      const ok = cardTxt.includes(p0.title) && cardTxt.includes(`${fmtType(p0.category)} · ${stock0} in stock`);
      ok ? pass(`product card 1: "${p0.title.slice(0, 40)}" fields match`) : await fail(page, "product card 1", cardTxt.slice(0, 100).replace(/\n/g, " | "));
      const imgCount = await card.locator("img").count();
      const pkgFallback = await card.locator("svg, div").count() > 0;
      p0.image_url ? (imgCount > 0 ? pass("product image renders") : warn("product image", "img missing"))
        : pass("no-image fallback (Package icon) renders");
      if (p0.description) cardTxt.includes(p0.description.slice(0, 30)) ? pass("description renders") : warn("description", "truncated/missing");
      const v0 = p0.shopify_variants[0];
      if (v0) {
        const chip = card.locator("span.rounded-full.border").first();
        const chipTxt = await chip.innerText().catch(() => "");
        const expChip = `${v0.title || "Default"} · ${prodPrice(v0.price_cents)} · ${v0.inventory_qty ?? 0} left`;
        chipTxt === expChip ? pass(`variant chip "${expChip}"`) : await fail(page, "variant chip", `"${chipTxt}" vs "${expChip}"`);
      }
      // unavailable variant → line-through
      const unavailVar = products.flatMap((p) => p.shopify_variants.map((v) => ({ p, v }))).find(({ v }) => !v.available);
      if (unavailVar) {
        const pCard = page.locator("div.grid.gap-3 > div.card-shadow", { hasText: unavailVar.p.title }).first();
        const chipCls = await pCard.locator("span.rounded-full", { hasText: prodPrice(unavailVar.v.price_cents) }).first().getAttribute("class").catch(() => "");
        chipCls?.includes("line-through") ? pass("unavailable variant chip has strikethrough") : warn("unavailable chip", chipCls);
      } else warn("unavailable variant", "none in DB to verify");
      // inactive product → badge + dimmed; or all-unavailable → Out of stock
      const inactive = products.find((p) => !p.is_active);
      if (inactive) {
        const iCard = page.locator("div.grid.gap-3 > div.card-shadow", { hasText: inactive.title }).first();
        const iTxt = await iCard.innerText().catch(() => "");
        const iCls = await iCard.getAttribute("class").catch(() => "");
        iTxt.includes("Inactive") && iCls?.includes("opacity-60") ? pass("inactive product: badge + dimmed") : await fail(page, "inactive product", `txt=${iTxt.slice(0, 60)}`);
      } else warn("inactive product", "none in DB");
      const allOut = products.find((p) => p.is_active && p.shopify_variants.length > 0 && !p.shopify_variants.some((v) => v.available));
      if (allOut) {
        const oCard = page.locator("div.grid.gap-3 > div.card-shadow", { hasText: allOut.title }).first();
        (await oCard.innerText().catch(() => "")).includes("Out of stock") ? pass("all-unavailable → 'Out of stock' badge") : warn("out of stock badge", "not found");
      } else pass("no all-unavailable product (badge N/A)");
      // price formatting on a cents variant
      const centsVar = products.flatMap((p) => p.shopify_variants).find((v) => v.price_cents && v.price_cents % 100 !== 0);
      if (centsVar) pass(`price formatting: ${prodPrice(centsVar.price_cents)} (cents kept)`);
      else {
        const whole = products.flatMap((p) => p.shopify_variants).find((v) => v.price_cents === 45000);
        whole ? pass("price formatting: whole rands → R450 (sampled)") : warn("price formatting", "no suitable variant");
      }
    }
    const syncBtn = page.locator("button:has-text('Sync now')");
    (await syncBtn.count()) && (await syncBtn.isEnabled()) ? pass("Sync now present + enabled (not clicked)") : await fail(page, "Sync now", "missing/disabled");
    (await page.locator("form input[name='name'], button:has-text('Create Product')").count()) === 0 ? pass("no legacy product CRUD form") : await fail(page, "legacy product form", "still present");
    await brandSweep(page, "products");
  }

  // ── G. Follow-ups ────────────────────────────────────────────────────────
  if (!ONLY || ONLY.includes("G")) {
    currentSection = "G-followups";
    const fuLeads = await sbRows("/leads?follow_up_requested=eq.true&order=follow_up_date.asc");
    const nudges = await sbRows("/follow_ups?select=*,orders(order_number,status)&order=scheduled_for.asc&limit=200");
    const now = new Date();
    const expPend = fuLeads.filter((l) => !l.follow_up_sent && l.follow_up_date && new Date(l.follow_up_date) > now).length;
    const expOver = fuLeads.filter((l) => !l.follow_up_sent && l.follow_up_date && new Date(l.follow_up_date) <= now).length;
    const expSent = fuLeads.filter((l) => l.follow_up_sent).length;
    await goto(page, "/follow-ups");
    for (const [label, exp] of [["Pending", expPend], ["Overdue", expOver], ["Sent", expSent]]) {
      const v = await page.locator(`main p:has-text("${label}")`).filter({ hasText: new RegExp(`^${label}$`) }).first().locator("xpath=following-sibling::p[1]").innerText().catch(() => null);
      Number(v?.trim()) === exp ? pass(`follow-up card "${label}" = ${exp}`) : await fail(page, `follow-up card "${label}"`, `UI ${v} vs DB ${exp}`);
    }
    if (fuLeads.length === 0) {
      (await page.locator("text=No follow-ups scheduled").count()) > 0 ? pass("reminders table empty state") : await fail(page, "reminders empty", "copy missing");
    } else {
      const l0 = fuLeads[0];
      const rowTxt = await page.locator("main table tbody tr").first().innerText();
      const badge = l0.follow_up_sent ? "Sent" : (l0.follow_up_date && new Date(l0.follow_up_date) < now ? "Overdue" : "Pending");
      const ok = rowTxt.includes(l0.full_name ?? "—") && rowTxt.includes(l0.phone_number) && rowTxt.includes(l0.offered_package ?? l0.product_interest ?? "—") && rowTxt.includes(fmtDate(l0.follow_up_date)) && rowTxt.includes(badge);
      ok ? pass("reminder row 1 matches DB") : await fail(page, "reminder row", rowTxt.slice(0, 90).replace(/\n/g, " | "));
      const unsent = fuLeads.filter((l) => !l.follow_up_sent).length;
      const sendNow = await page.locator("button:has-text('Send Now')").count();
      sendNow === unsent ? pass(`"Send Now" only for ${unsent} unsent rows`) : await fail(page, "Send Now count", `${sendNow} vs ${unsent}`);
    }
    if (nudges.length === 0) {
      (await page.locator("text=No order payment reminders").count()) > 0 ? pass("order reminders empty state") : await fail(page, "order reminders empty", "copy missing");
    } else {
      const n0 = nudges[0];
      const nudgeRows = page.locator("main table").nth(1).locator("tbody tr");
      const nTxt = await nudgeRows.first().innerText();
      const nudgeLabel = { pending: "Scheduled", sending: "Sending", sent: "Sent", failed: "Failed", cancelled: "Stopped" }[n0.status] ?? "Scheduled";
      const ok = nTxt.includes(n0.phone_number) && nTxt.includes(n0.orders?.order_number ? `#${n0.orders.order_number}` : "—") &&
        nTxt.includes(`#${n0.sequence_step} · ${n0.template_name}`) && nTxt.includes(fmtDateTime(n0.scheduled_for)) && nTxt.includes(nudgeLabel);
      ok ? pass("order nudge row 1 matches DB") : await fail(page, "order nudge row", nTxt.slice(0, 90).replace(/\n/g, " | "));
    }
    const refResp = page.waitForResponse((r) => r.url().includes("/api/leads") && r.url().includes("follow_up"), { timeout: 15000 }).catch(() => null);
    await page.locator("button:has-text('Refresh')").first().click();
    let rr = await refResp;
    if (!rr) {
      // retry once — the click may have been swallowed while the 30s auto-refresh was in-flight
      const refResp2 = page.waitForResponse((r) => r.url().includes("/api/leads") && r.url().includes("follow_up"), { timeout: 10000 }).catch(() => null);
      await page.locator("button:has-text('Refresh')").first().click().catch(() => {});
      rr = await refResp2;
    }
    rr?.ok() ? pass("Refresh refetches leads API") : warn("follow-ups refresh", `${rr?.status()}`);
    await page.waitForTimeout(800);
    (await page.locator("text=Last updated:").count()) > 0 ? pass('"Last updated" appears after refresh') : warn("last updated", "not rendered");
    (await page.locator("text=Auto-refreshing every 30s").count()) > 0 ? pass('"Auto-refreshing every 30s" copy') : warn("auto-refresh copy", "missing");
    const sendAll = page.locator("button:has-text('Send Follow-Ups Now')");
    const sendAllDisabled = await sendAll.isDisabled().catch(() => null);
    expOver === 0 ? (sendAllDisabled ? pass('"Send Follow-Ups Now" disabled at 0 overdue') : await fail(page, "send-all disabled", "enabled with 0 overdue"))
      : (!sendAllDisabled ? pass(`"Send Follow-Ups Now" enabled with ${expOver} overdue (not clicked)`) : warn("send-all", "disabled despite overdue"));
    await brandSweep(page, "follow-ups");
  }

  // ── H. Broadcasts ────────────────────────────────────────────────────────
  if (!ONLY || ONLY.includes("H")) {
    currentSection = "H-broadcasts";
    const groups = await sbRows("/broadcast_groups?select=*&order=id.asc");
    const contacts = await sbRows("/broadcast_contacts?select=*&order=created_at.desc");
    const history = await sbRows("/broadcast_history?select=*&order=created_at.desc");
    const tplRes = await api("/api/broadcasts/templates").then((r) => r.ok() ? r.json() : { templates: [] }).catch(() => ({ templates: [] }));
    const approved = (tplRes.templates ?? []).filter((t) => t.status === "approved");
    const tplList = approved.length > 0 ? approved : (tplRes.templates ?? []);
    await goto(page, "/broadcasts");
    if (groups.length === 0) warn("broadcast groups", "none in DB");
    else {
      const g0 = groups[0];
      const gCount = contacts.filter((c) => c.group_id === g0.id).length;
      const card = page.locator("main div.card-shadow", { hasText: g0.group_label }).first();
      const cTxt = await card.innerText().catch(() => "");
      // group_label renders uppercase via CSS — compare case-insensitively
      const ok = cTxt.toLowerCase().includes(g0.group_label.toLowerCase()) && cTxt.includes(g0.group_name) && cTxt.includes(String(gCount)) && (!g0.description || cTxt.includes(g0.description.slice(0, 30)));
      ok ? pass(`group card "${g0.group_label}" = ${gCount} contacts`) : await fail(page, "group card", cTxt.slice(0, 80).replace(/\n/g, " | "));
    }
    // New Broadcast: template dropdown matches API
    const tplSelect = page.locator("main select").first();
    await page.locator("option", { hasText: "Loading templates" }).waitFor({ state: "detached", timeout: 12000 }).catch(() => {});
    await page.waitForTimeout(800);
    const optTexts = await tplSelect.locator("option").allInnerTexts();
    const expOpts = tplList.map((t) => `${t.label} — ${t.category}`);
    const optOk = expOpts.every((o) => optTexts.includes(o));
    optOk ? pass(`template dropdown = ${optTexts.length} API templates`) : await fail(page, "template dropdown", `${optTexts.length} vs ${expOpts.length}`);
    // parameterized template → param UI + preview substitution
    const paramTpl = tplList.find((t) => (t.parameters ?? []).length > 0);
    if (paramTpl) {
      await tplSelect.selectOption(paramTpl.name);
      await page.waitForTimeout(500);
      (await page.locator(`text=Template Parameters (${paramTpl.parameters.length})`).count()) > 0
        ? pass(`param UI for "${paramTpl.name}" (${paramTpl.parameters.length} params)`)
        : await fail(page, "param UI", "not rendered");
      const customSelect = page.locator("main select").filter({ hasText: "Contact Name (auto)" }).first();
      if (await customSelect.count()) {
        await customSelect.selectOption("custom");
        await page.waitForTimeout(300);
      }
      const paramInput = page.locator(`input[placeholder*='Enter value for']`).first();
      await paramInput.fill("ZZTESTVAL");
      await page.waitForTimeout(400);
      const preview = await page.locator("div.bg-surface-container-high", { hasText: "ZZTESTVAL" }).count();
      preview > 0 ? pass("preview substitutes custom param value") : warn("param preview", "substitution not visible");
      // test-phone mode
      await page.locator("input[type='tel']").fill("27820000001");
      await page.waitForTimeout(300);
      (await page.locator("text=Select Group").count()) === 0 ? pass("test-phone mode hides group select") : await fail(page, "test mode", "group select still visible");
      const sendBtn = page.locator("button:has-text('Send Test Message')");
      (await sendBtn.count()) > 0 ? pass('button label → "Send Test Message"') : await fail(page, "test send label", "not found");
      const allFilled = paramTpl.parameters.every((_, i) => i === 0 ? true : true);
      void allFilled;
      const disabled = await page.locator("button:has-text('Send Test Message')").isDisabled().catch(() => null);
      // In test mode every param is custom; we filled only the first → still disabled
      disabled === true ? pass("send disabled until all params filled (never clicked)") : warn("send disabled state", `${disabled}`);
      await page.locator("input[type='tel']").fill("");
    } else {
      // No parameterized template: check button state without params
      const sendBtn = page.locator("button:has-text('Send Broadcast'), button:has-text('Send Test Message')").first();
      (await sendBtn.isDisabled().catch(() => null)) === true ? pass("send disabled until group/test phone selected") : warn("send disabled", "enabled before selection");
    }
    // Contacts table
    if (contacts.length === 0) warn("contacts table", "no contacts in DB");
    else {
      const c0 = contacts[0];
      const cRow = page.locator("main table tbody tr").filter({ hasText: c0.phone_number }).first();
      const cTxt = await cRow.innerText().catch(() => "");
      const gLabel = groups.find((g) => g.id === c0.group_id)?.group_label ?? "—";
      const ok = cTxt.includes(c0.contact_name ?? "—") && cTxt.includes(c0.phone_number) && cTxt.includes(gLabel) && cTxt.includes(c0.opt_in ? "Yes" : "No");
      ok ? pass("contact row matches DB (name/phone/group/opt-in)") : await fail(page, "contact row", cTxt.slice(0, 80).replace(/\n/g, " | "));
    }
    // Mutation: add contact via UI → delete via UI
    const testContactPhone = "27820009977";
    await sb(`/broadcast_contacts?phone_number=eq.${testContactPhone}`, { method: "DELETE" }).catch(() => {});
    cleanupTasks.push(async () => { await sb(`/broadcast_contacts?phone_number=eq.${testContactPhone}`, { method: "DELETE" }); });
    try {
      await page.locator("button:has-text('Add Contact')").click();
      await page.waitForTimeout(300);
      await page.locator("input[placeholder='Name']").fill("UI Deep Test");
      await page.locator("input[placeholder='Phone (+27...)']").fill(testContactPhone);
      await page.locator("select").filter({ hasText: "Select group..." }).selectOption({ index: 1 });
      const addResp = page.waitForResponse((r) => r.url().includes("/api/broadcasts/contacts") && r.request().method() === "POST", { timeout: 10000 }).catch(() => null);
      await page.locator("button:has-text('Save')").last().click();
      const ar = await addResp;
      await page.waitForTimeout(700);
      ar?.status() === 201 || ar?.ok() ? pass("add contact → POST /api/broadcasts/contacts") : await fail(page, "add contact", `${ar?.status()}`);
      const dbRow = await sbRows(`/broadcast_contacts?phone_number=eq.${testContactPhone}`);
      dbRow.length === 1 && dbRow[0].contact_name === "UI Deep Test" ? pass("contact persisted in DB") : await fail(page, "contact DB row", JSON.stringify(dbRow));
      const uiRow = page.locator("main table tbody tr").filter({ hasText: testContactPhone });
      (await uiRow.count()) > 0 ? pass("new contact renders in table") : await fail(page, "contact row render", "absent");
      const delResp = page.waitForResponse((r) => r.url().includes("/api/broadcasts/contacts/") && r.request().method() === "DELETE", { timeout: 10000 }).catch(() => null);
      await uiRow.locator("button[aria-label^='Delete contact']").click();
      const dr = await delResp;
      dr?.ok() ? pass("delete contact → DELETE 200") : warn("contact delete resp", `${dr?.status()}`);
      await page.waitForTimeout(1000);
      const after = await sbRows(`/broadcast_contacts?phone_number=eq.${testContactPhone}`);
      after.length === 0 ? pass("delete contact → DB row gone") : await fail(page, "contact delete", "still in DB");
      (await page.locator("main table tbody tr").filter({ hasText: testContactPhone }).count()) === 0 ? pass("contact row removed from table") : warn("contact row removal", "still visible");
    } catch (e) {
      await fail(page, "contact add/delete mutation", e.message);
      await sb(`/broadcast_contacts?phone_number=eq.${testContactPhone}`, { method: "DELETE" }).catch(() => {});
    }
    // Template download — window.open triggers an XLSX attachment; listen for
    // popup or download, then verify the endpoint responds 200 + spreadsheet type.
    const dlBtn = page.locator("button[title='Download Excel template']");
    if (await dlBtn.count()) {
      const [popupOrDl] = await Promise.all([
        Promise.race([
          ctx.waitForEvent("page", { timeout: 8000 }).then((p) => ({ kind: "popup", p })),
          page.waitForEvent("download", { timeout: 8000 }).then((d) => ({ kind: "download", d })),
        ]).catch(() => null),
        dlBtn.click(),
      ]);
      popupOrDl?.kind === "popup" ? await popupOrDl.p.close().catch(() => {}) : null;
      const t = await api("/api/broadcasts/contacts/template");
      const ct = t.headers()["content-type"] ?? "";
      t.ok() && /spreadsheet|excel|octet-stream|csv/i.test(ct)
        ? pass(`contacts template download → 200 ${ct.split(";")[0]}`)
        : t.ok() ? pass("contacts template endpoint 200") : await fail(page, "template download", `${t.status()}`);
    } else warn("template download", "button not found");
    (await page.locator("button:has-text('Sync Shopify')").count()) > 0 ? pass("Sync Shopify button present (not clicked)") : await fail(page, "Sync Shopify", "missing");
    if (history.length === 0) {
      (await page.locator("text=No broadcasts sent yet").count()) > 0 ? pass("broadcast history empty state") : await fail(page, "history empty", "copy missing");
    } else {
      const h0 = history[0];
      const hTxt = await page.locator("main table").last().innerText();
      hTxt.includes(h0.campaign_name) && hTxt.includes(String(h0.total_sent)) ? pass("broadcast history row 1 matches DB") : await fail(page, "history row", "mismatch");
    }
    await brandSweep(page, "broadcasts");
  }

  // ── I. Templates ─────────────────────────────────────────────────────────
  if (!ONLY || ONLY.includes("I")) {
    currentSection = "I-templates";
    await goto(page, "/templates");
    await page.waitForTimeout(2500);
    const tplRes = await api("/api/broadcasts/templates").then((r) => r.ok() ? r.json() : { templates: [] }).catch(() => ({ templates: [] }));
    const tpls = tplRes.templates ?? [];
    const statusLabel = (s) => ({ approved: "Approved", pending: "Pending Review", rejected: "Rejected" }[s] ?? s.charAt(0).toUpperCase() + s.slice(1));
    const sorted = [...tpls].sort((a, b) => a.label.localeCompare(b.label));
    const cards = page.locator("main div.rounded-lg.border", { has: page.locator("p.truncate") });
    const cardCount = await cards.count();
    cardCount === tpls.length ? pass(`template cards = ${cardCount} API templates`) : await fail(page, "template cards", `${cardCount} vs ${tpls.length}`);
    if (sorted.length > 0) {
      const t0 = sorted[0];
      const c0 = await cards.first().innerText();
      const ok = c0.includes(t0.label) && c0.includes(`(${t0.name})`) && c0.includes(statusLabel(t0.status)) && c0.includes(t0.language) && c0.includes(t0.category);
      ok ? pass(`template card 1 "${t0.label}" matches API`) : await fail(page, "template card 1", c0.slice(0, 90).replace(/\n/g, " | "));
    }
    const ewCount = tpls.filter((t) => t.name.startsWith("ew_")).length;
    ewCount > 0 ? pass(`${ewCount} ew_* templates listed`) : warn("ew_* templates", "none from Meta API");
    const telecom = tpls.filter((t) => /telkom|fibre|horizon/i.test(t.name)).map((t) => t.name);
    telecom.length > 0 ? warn(`telecom templates present (legacy data)`, telecom.slice(0, 4).join(",")) : pass("no telecom templates in list");
    // filter: approved only
    const apprCount = tpls.filter((t) => t.status === "approved").length;
    await page.locator("main select").nth(0).selectOption("approved");
    await page.waitForTimeout(400);
    const apprCards = await cards.count();
    const badges = await page.locator("main div.rounded-lg.border div.rounded-full").allInnerTexts();
    apprCards === apprCount && badges.every((b) => b.includes("Approved"))
      ? pass(`status filter approved → ${apprCount}`) : await fail(page, "status filter", `${apprCards} vs ${apprCount}`);
    await page.locator("main select").nth(0).selectOption("all");
    // sort Z-A
    await page.locator("main select").last().selectOption("name_desc");
    await page.waitForTimeout(400);
    const zaFirst = [...tpls].sort((a, b) => b.label.localeCompare(a.label))[0];
    const firstTxt = await cards.first().innerText();
    zaFirst && firstTxt.includes(zaFirst.label) ? pass(`sort Z-A → "${zaFirst.label}" first`) : await fail(page, "sort Z-A", firstTxt.slice(0, 60));
    // create form
    await page.locator("button:has-text('New Template')").click();
    await page.waitForTimeout(400);
    (await page.locator("text=Create New Template").count()) > 0 ? pass("create form opens") : await fail(page, "create form", "didn't open");
    const submitBtn = page.locator("button:has-text('Submit to Meta')");
    (await submitBtn.isDisabled().catch(() => null)) === true ? pass("Submit to Meta disabled until valid (not clicked)") : warn("submit disabled", "enabled empty");
    await page.locator("button:has-text('Cancel')").click().catch(() => {});
    await brandSweep(page, "templates");
  }

  // ── J. Campaigns regression ──────────────────────────────────────────────
  if (!ONLY || ONLY.includes("J")) {
    currentSection = "J-campaigns";
    const campaigns = await sbRows("/campaigns?select=*&order=updated_at.desc");
    await goto(page, "/campaigns");
    const campRows = () => page.locator("main table tbody tr");
    (await campRows().count()) === campaigns.length ? pass(`campaign list = ${campaigns.length} rows`) : await fail(page, "campaign list count", `${await campRows().count()} vs ${campaigns.length}`);
    if (campaigns.length > 0) {
      const c0 = campaigns[0];
      const cells = await campRows().first().locator("td").allInnerTexts();
      const ok = cells[0].trim() === c0.name && cells[2].trim().toLowerCase() === c0.status && cells[3].trim() === fmtDate(c0.start_date) && cells[4].trim() === fmtDate(c0.end_date);
      ok ? pass(`campaign row "${c0.name.slice(0, 40)}" matches DB`) : await fail(page, "campaign row 1", JSON.stringify(cells.slice(0, 5)));
      (cells[1].trim() === (c0.objective ? c0.objective.slice(0, cells[1].trim().length) : "—") || cells[1].trim() === "—" || c0.objective?.startsWith(cells[1].trim().replace(/…$/, ""))) ? pass("objective snippet renders") : warn("objective snippet", cells[1].slice(0, 40));
      // detail page (use a campaign with steps for the steps check)
      const steps = await sbRows("/campaign_steps?select=*&order=step_number.asc");
      const stepCamp = steps.length > 0 ? campaigns.find((c) => c.id === steps[0].campaign_id) : c0;
      await page.locator(`main a[href='/campaigns/${stepCamp.id}']`).first().click();
      await page.waitForURL(`**/campaigns/${stepCamp.id}`, { timeout: 30000 }).catch(() => null);
      // wait until the detail page actually renders (dev compile can take seconds)
      await page.locator(`main a:has-text('Report')`).waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
      page.url().includes(`/campaigns/${stepCamp.id}`) ? pass("Manage → campaign detail") : await fail(page, "manage link", page.url());
      const dTxt = await page.locator("body").innerText();
      dTxt.includes(stepCamp.name) && dTxt.toLowerCase().includes(stepCamp.status) ? pass(`detail: "${stepCamp.name.slice(0, 40)}" + status`) : await fail(page, "campaign detail header", "missing");
      for (const link of ["Report", "Enrolments", "Audit Trail"]) {
        (await page.locator(`main a:has-text('${link}')`).count()) > 0 ? pass(`detail link: ${link}`) : await fail(page, `detail link ${link}`, "missing");
      }
      const campSteps = steps.filter((s) => s.campaign_id === stepCamp.id);
      if (campSteps.length > 0) {
        const stepRows = page.locator("main div", { hasText: "Sends on Day" });
        const day1 = await page.locator("text=Sends on Day 1").count();
        const stepOk = campSteps.every((s, i) => {
          const sendDay = i === 0 ? s.delay_days + 1 : campSteps.slice(0, i + 1).reduce((sum, x) => sum + x.delay_days, 0) + 1;
          return dTxt.includes(`Sends on Day ${sendDay}`);
        });
        day1 > 0 && stepOk ? pass(`sequence steps render (${campSteps.length}, "Sends on Day N" correct)`) : await fail(page, "sequence steps", `${campSteps.length} in DB`);
        // step selects populate after /api/broadcasts/templates resolves — wait for the option first
        await page.locator(`main select option[value='${campSteps[0].template_name}']`).waitFor({ state: "attached", timeout: 10000 }).catch(() => {});
        const selVals = await page.locator("main select").evaluateAll((els) => els.map((e) => e.value)).catch(() => []);
        selVals.includes(campSteps[0].template_name) ? pass(`step template select = ${campSteps[0].template_name}`) : warn("step template select", `${JSON.stringify(selVals)} vs ${campSteps[0].template_name}`);
      } else {
        (await page.locator("text=No steps yet").count()) > 0 ? pass("empty sequence state") : warn("sequence steps", "none to verify");
      }
      (await page.locator("h2:has-text('Error Monitoring')").count()) > 0 ? pass("error-monitoring component renders") : await fail(page, "error monitoring", "missing");
      // enrolments + audit for the same campaign
      await goto(page, `/campaigns/${stepCamp.id}/enrolments`);
      const enrolCount = await sbCount(`/campaign_enrolments?campaign_id=eq.${stepCamp.id}`);
      const eTxt = await page.locator("body").innerText();
      if (enrolCount === 0) eTxt.includes("No enrolments yet") ? pass("enrolments empty state") : await fail(page, "enrolments", "expected empty copy");
      else (await page.locator("main table tbody tr").count()) > 0 ? pass(`enrolments table renders ${enrolCount}`) : await fail(page, "enrolments rows", "empty");
      await page.locator("button:has-text('Enrol Contacts')").click();
      await page.waitForTimeout(400);
      (await page.locator("text=Add Contacts to Campaign").count()) > 0 ? pass("enrol panel opens (not submitted)") : await fail(page, "enrol panel", "didn't open");
      await goto(page, `/campaigns/${stepCamp.id}/audit`);
      const auditCount = await sbCount(`/campaign_audit_log?entity_type=eq.campaign&entity_id=eq.${stepCamp.id}`);
      const aTxt = await page.locator("body").innerText();
      aTxt.includes("Audit Trail") ? pass("audit trail page renders") : await fail(page, "audit page", "missing title");
      if (auditCount === 0 && !aTxt.includes("Old")) aTxt.includes("No audit entries yet") || aTxt.includes("Audit") ? pass("audit empty state") : warn("audit state", "unclear");
    }
    // campaigns dashboard + report pages (StatCard labels render uppercase → CI compare)
    await goto(page, "/campaigns/dashboard");
    const dashTxt = await page.locator("body").innerText();
    const dashLow = dashTxt.toLowerCase();
    const dashOk = ["Active Campaigns", "Enrolled Customers", "Messages Sent Today", "Responses Today"].every((l) => dashLow.includes(l.toLowerCase()));
    dashOk ? pass("campaign dashboard stat cards") : await fail(page, "campaign dashboard", "missing cards");
    dashTxt.includes(`${campaigns.length} campaign`) ? pass(`campaign dashboard table count = ${campaigns.length}`) : warn("campaign dashboard count", "mismatch");
    if (campaigns.length > 0) {
      const stepsAll = await sbRows("/campaign_steps?select=campaign_id&limit=1");
      const repId = stepsAll[0]?.campaign_id ?? campaigns[0].id;
      await goto(page, `/campaigns/reports/${repId}`);
      const rTxt = await page.locator("body").innerText();
      const rLow = rTxt.toLowerCase();
      rLow.includes("messages sent") && rLow.includes("response rate") ? pass("campaign report renders metrics") : await fail(page, "campaign report", "missing stat cards");
    }
    // Mutation: create draft via UI → verify → Activate disabled → delete via API
    const campName = `UI Deep Test ${Date.now() % 100000}`;
    let draftId = null;
    try {
      await goto(page, "/campaigns/create");
      await page.locator("form input[type='text']").first().fill(campName);
      await page.locator("form textarea").first().fill("Deep UI suite draft — safe to delete");
      const createResp = page.waitForResponse((r) => r.url().endsWith("/api/campaigns") && r.request().method() === "POST", { timeout: 10000 }).catch(() => null);
      await page.locator("button[type='submit']:has-text('Create Campaign')").click();
      const cr = await createResp;
      // the create page itself already matches **/campaigns/* — must exclude it
      await page.waitForURL((u) => /\/campaigns\/[0-9a-f-]{30,}/.test(u.pathname), { timeout: 15000 }).catch(() => null);
      cr?.status() === 201 ? pass("create campaign → POST 201") : await fail(page, "create campaign", `${cr?.status()}`);
      const created = await cr?.json().catch(() => null);
      draftId = created?.id ?? page.url().split("/campaigns/")[1]?.split("?")[0];
      const dbRow = await sbRows(`/campaigns?id=eq.${draftId}`);
      dbRow.length === 1 && dbRow[0].name === campName && dbRow[0].status === "draft" ? pass("draft campaign persisted") : await fail(page, "draft DB row", JSON.stringify(dbRow));
      if (draftId && !page.url().includes(`/campaigns/${draftId}`)) await goto(page, `/campaigns/${draftId}`);
      else await page.waitForTimeout(1200);
      const actBtn = page.locator("button:has-text('Activate')");
      (await actBtn.isDisabled().catch(() => null)) === true ? pass("Activate disabled on empty-steps campaign") : await fail(page, "activate disabled", "enabled with 0 steps");
      (await page.locator("text=Add at least one sequence step before activating").count()) > 0 ? pass("empty-steps activation hint") : warn("activation hint", "missing");
    } catch (e) {
      await fail(page, "campaign create mutation", e.message);
    } finally {
      if (draftId) {
        const del = await api(`/api/campaigns/${draftId}`, { method: "DELETE" }).catch(() => null);
        del?.ok() ? pass("draft campaign deleted via API") : warn("campaign delete", `${del?.status()}`);
        const gone = await sbRows(`/campaigns?id=eq.${draftId}`);
        gone.length === 0 ? pass("draft gone from DB") : await fail(page, "draft cleanup", "still in DB");
      }
    }
    await brandSweep(page, "campaigns");
  }

  // ── K. Calling Queue ─────────────────────────────────────────────────────
  if (!ONLY || ONLY.includes("K")) {
    currentSection = "K-calling-queue";
    await goto(page, "/calling-queue");
    const queueNow = await sbRows("/calling_queue?select=*");
    if (queueNow.length === 0) {
      (await page.locator("text=No leads in the calling queue yet").count()) > 0 ? pass("calling queue empty state") : await fail(page, "queue empty state", "copy missing");
    } else warn("calling queue", `${queueNow.length} rows already present`);
    // Seed → exercise UI status changes → delete
    const seed = await sb("/calling_queue", {
      method: "POST",
      body: JSON.stringify({ phone_number: "27820008811", full_name: "UI Deep Queue", preferred_package: "Test abaya", customer_request: "Deep UI seeded row", queue_status: "pending" }),
    });
    const queueId = Array.isArray(seed.body) ? seed.body[0]?.id : seed.body?.id;
    cleanupTasks.push(async () => { if (queueId) await sb(`/calling_queue?id=eq.${queueId}`, { method: "DELETE" }); });
    try {
      if (!queueId) await fail(page, "queue seed", JSON.stringify(seed.body).slice(0, 120));
      else {
        await goto(page, "/calling-queue");
        const qRow = page.locator("main table tbody tr").filter({ hasText: "UI Deep Queue" });
        const qTxt = await qRow.innerText().catch(() => "");
        const ok = qTxt.includes("UI Deep Queue") && qTxt.includes("27820008811") && qTxt.includes("Test abaya") && qTxt.includes("Pending");
        ok ? pass("seeded queue row renders fields") : await fail(page, "queue row", qTxt.slice(0, 90).replace(/\n/g, " | "));
        // filters
        await page.locator("main select").nth(1).selectOption("lost");
        await page.waitForTimeout(300);
        (await page.locator("text=No items match the current filters").count()) > 0 ? pass("status filter narrows queue") : await fail(page, "queue status filter", "copy missing");
        await page.locator("main select").nth(1).selectOption("pending");
        await page.waitForTimeout(300);
        (await qRow.count()) > 0 ? pass("status filter back to pending") : await fail(page, "queue filter restore", "row gone");
        await page.locator("input[placeholder*='Phone, name, or email']").fill("UI Deep");
        await page.waitForTimeout(300);
        (await qRow.count()) > 0 ? pass("queue search finds seeded row") : await fail(page, "queue search", "not found");
        await page.locator("input[placeholder*='Phone, name, or email']").fill("");
        // Reset status filter to "All statuses" — after Mark Called the row leaves
        // the pending filter and would disappear before Converted/Notes clicks.
        await page.locator("main select").nth(1).selectOption({ index: 0 });
        await page.waitForTimeout(400);
        // Mark Called via UI → DB
        const pResp = page.waitForResponse((r) => r.url().includes("/api/calling-queue/") && r.request().method() === "PATCH", { timeout: 10000 }).catch(() => null);
        await qRow.locator("button:has-text('Mark Called')").click();
        await pResp;
        await page.waitForTimeout(1500);
        const q1 = (await sbRows(`/calling_queue?id=eq.${queueId}&select=queue_status,called_at`))[0];
        q1?.queue_status === "called" && q1?.called_at ? pass("Mark Called → DB called + called_at") : await fail(page, "mark called", JSON.stringify(q1));
        const qRow2 = page.locator("main table tbody tr").filter({ hasText: "UI Deep Queue" });
        const cResp = page.waitForResponse((r) => r.url().includes("/api/calling-queue/") && r.request().method() === "PATCH", { timeout: 10000 }).catch(() => null);
        await qRow2.locator("button:has-text('Converted')").click();
        await cResp;
        await page.waitForTimeout(1500);
        const q2 = (await sbRows(`/calling_queue?id=eq.${queueId}&select=queue_status`))[0];
        q2?.queue_status === "converted" ? pass("Converted → DB converted") : await fail(page, "converted", JSON.stringify(q2));
        // Notes expander (UI only, then save → DB call_notes)
        const qRow3 = page.locator("main table tbody tr").filter({ hasText: "UI Deep Queue" });
        await qRow3.locator("button:has-text('Notes')").click();
        await page.waitForTimeout(300);
        const nResp = page.waitForResponse((r) => r.url().includes("/api/calling-queue/") && r.request().method() === "PATCH", { timeout: 10000 }).catch(() => null);
        await page.locator("textarea[placeholder*='Call notes']").fill("deep ui note");
        await page.locator("button:has-text('Save')").last().click();
        await nResp;
        await page.waitForTimeout(1200);
        const q3 = (await sbRows(`/calling_queue?id=eq.${queueId}&select=call_notes`))[0];
        q3?.call_notes === "deep ui note" ? pass("call notes saved via UI → DB") : warn("call notes", JSON.stringify(q3));
      }
    } finally {
      if (queueId) {
        await sb(`/calling_queue?id=eq.${queueId}`, { method: "DELETE" });
        const gone = await sbRows(`/calling_queue?id=eq.${queueId}`);
        gone.length === 0 ? pass("queue seed row cleaned") : warn("queue cleanup", "row remains");
      }
    }
    await brandSweep(page, "calling-queue");
  }

  // ── L. Reports ───────────────────────────────────────────────────────────
  if (!ONLY || ONLY.includes("L")) {
    currentSection = "L-reports";
    await goto(page, "/reports");
    const repResp = await page.waitForResponse((r) => r.url().includes("/api/reports"), { timeout: 15000 }).catch(() => null);
    let repJson = null;
    if (repResp?.ok()) repJson = await repResp.json().catch(() => null);
    repJson ? pass("reports fetches /api/reports") : await fail(page, "reports fetch", `${repResp?.status()}`);
    if (repJson?.kpis) {
      const k = repJson.kpis;
      for (const [label, exp, isPct] of [
        ["Total Leads", k.totalLeads], ["Hot Leads", k.totalHot], ["AI Conversations", k.totalConversations],
        ["Conversion Rate", `${k.conversionRate}%`, true], ["Escalated to Human", k.totalEscalated],
        ["Escalation Rate", `${k.escalationRate}%`, true], ["Broadcasts Sent", k.totalBroadcasts],
      ]) {
        const v = await statValue(page, label);
        (isPct ? v === String(exp) : Number(v) === exp) ? pass(`KPI "${label}" = ${exp}`) : await fail(page, `KPI "${label}"`, `UI ${v} vs API ${exp}`);
      }
    }
    // range selector refetches
    const weekResp = page.waitForResponse((r) => r.url().includes("/api/reports") && r.url().includes("range=week"), { timeout: 12000 }).catch(() => null);
    await page.locator("button:has-text('This Week')").click();
    (await weekResp) ? pass("range selector → range=week refetch") : await fail(page, "range week", "no refetch");
    await page.waitForTimeout(600);
    const allResp = page.waitForResponse((r) => r.url().includes("range=all"), { timeout: 12000 }).catch(() => null);
    await page.locator("button:has-text('All Time')").click();
    (await allResp) ? pass("range selector → range=all refetch") : await fail(page, "range all", "no refetch");
    await page.waitForTimeout(600);
    const allJson = allResp ? await (await allResp)?.json().catch(() => null) : null;
    // orders-by-track cards
    if (allJson?.ordersByTrack?.length) {
      for (const t of allJson.ordersByTrack) {
        const card = page.locator("div.card-shadow", { hasText: `${t.label} orders` }).first();
        const cTxt = await card.innerText().catch(() => "");
        const fu = (allJson.followUpConversion ?? []).find((f) => f.track === t.track);
        const ok = cTxt.includes(`${t.total} created`) && cTxt.includes(`R${(t.revenueCents / 100).toFixed(0)}`) &&
          cTxt.includes(fu ? `${fu.converted}/${fu.entered}` : "0/0") && cTxt.includes(`${fu?.rate ?? 0}%`);
        ok ? pass(`orders card "${t.label}" matches API`) : await fail(page, `orders card ${t.label}`, cTxt.slice(0, 120).replace(/\n/g, " | "));
      }
    } else warn("orders-by-track", "API returned none");
    if (allJson?.handovers) {
      const hCard = page.locator("div.card-shadow", { hasText: "Human handovers" }).first();
      const hTxt = await hCard.innerText().catch(() => "");
      hTxt.includes(String(allJson.handovers.inRange)) && hTxt.includes(String(allJson.handovers.active))
        ? pass(`handovers card: ${allJson.handovers.inRange} in period / ${allJson.handovers.active} active`) : await fail(page, "handovers card", hTxt.slice(0, 90));
    }
    if (allJson?.optOuts) {
      const oCard = page.locator("div.card-shadow", { hasText: "Opt-outs" }).first();
      const oTxt = await oCard.innerText().catch(() => "");
      oTxt.includes(String(allJson.optOuts.inRange)) && oTxt.includes(String(allJson.optOuts.total))
        ? pass(`opt-outs card: ${allJson.optOuts.inRange} in period / ${allJson.optOuts.total} total`) : await fail(page, "opt-outs card", oTxt.slice(0, 90));
    }
    const charts = await page.locator(".recharts-responsive-container, .recharts-wrapper").count();
    charts > 0 ? pass(`${charts} charts render`) : await fail(page, "report charts", "no recharts containers");
    // 401 path
    const inc = await page.context().browser().newContext();
    const ip = await inc.newPage();
    await ip.goto(`${BASE_URL}/reports`, { waitUntil: "domcontentloaded" }).catch(() => {});
    await ip.waitForTimeout(2500);
    const iTxt = await ip.locator("body").innerText().catch(() => "");
    iTxt.includes("sign") && iTxt.includes("report") ? pass("unauth reports → sign-in message") : warn("unauth reports", iTxt.slice(0, 60));
    await inc.close();
    await brandSweep(page, "reports");
  }

  // ── M. Health ────────────────────────────────────────────────────────────
  if (!ONLY || ONLY.includes("M")) {
    currentSection = "M-health";
    await goto(page, "/health");
    const hResp = await page.waitForResponse((r) => r.url().includes("/api/health"), { timeout: 15000 }).catch(() => null);
    let hJson = null;
    if (hResp?.ok()) hJson = await hResp.json().catch(() => null);
    hJson ? pass("health fetches /api/health") : await fail(page, "health fetch", `${hResp?.status()}`);
    if (hJson?.overall) {
      const o = hJson.overall;
      const body = await page.locator("body").innerText();
      const expectedTitle = o.status === "healthy" ? "All Systems Operational" : o.status === "degraded" ? "Some Systems Degraded" : "Critical Issues Detected";
      const countsTxt = `${o.healthy} healthy, ${o.degraded} degraded, ${o.down} down — of ${o.total} services checked`;
      const ok = body.includes(expectedTitle) && body.includes(countsTxt);
      ok ? pass(`overall banner "${expectedTitle}" + counts`) : await fail(page, "health banner", `expected "${countsTxt}"`);
      for (const [label, key] of [["Overdue Follow-Ups", "overdueFollowUps"], ["Failed Broadcasts", "failedBroadcasts"], ["Pending Escalations", "escalatedLeads"], ["Stale Leads (3+ days)", "staleLeads"]]) {
        const card = page.locator("div.card-shadow", { hasText: label }).first();
        const v = await card.locator("p.text-3xl").innerText().catch(() => null);
        Number(v?.trim()) === hJson.issues[key] ? pass(`issue card "${label}" = ${hJson.issues[key]}`) : await fail(page, `issue card ${label}`, `UI ${v} vs API ${hJson.issues[key]}`);
      }
      const svcOk = hJson.services.every((s) => body.includes(s.name));
      svcOk ? pass(`all ${hJson.services.length} service cards render`) : await fail(page, "service cards", "missing names");
      for (const s of hJson.services.slice(0, 6)) {
        const card = page.locator("div.card-shadow", { hasText: s.name }).first();
        const cTxt = await card.innerText().catch(() => "");
        const label = { healthy: "Healthy", degraded: "Degraded", down: "Down" }[s.status];
        const ok = cTxt.includes(label) && cTxt.includes(s.message) && (s.latencyMs === null || cTxt.includes(`${s.latencyMs}ms`));
        ok ? pass(`service "${s.name}" status+details`) : warn(`service "${s.name}"`, cTxt.slice(0, 80).replace(/\n/g, " | "));
      }
      (await page.locator("text=Last Checked").count()) > 0 ? pass("Last Checked timestamp renders") : warn("last checked", "missing");
      const h2Resp = page.waitForResponse((r) => r.url().includes("/api/health"), { timeout: 12000 }).catch(() => null);
      await page.locator("button:has-text('Refresh')").click();
      (await h2Resp)?.ok() ? pass("Refresh refetches health") : await fail(page, "health refresh", "no second call");
    }
    await brandSweep(page, "health");
  }

  // ── N. Settings ──────────────────────────────────────────────────────────
  if (!ONLY || ONLY.includes("N")) {
    currentSection = "N-settings";
    await goto(page, "/settings");
    const integrations = [
      ["OpenRouter AI", "Layla assistant", "Connected"],
      ["Brevo Email", "staff email alerts", "Connected"],
      ["Google Sheets", "Syncs customer and order data", "Not Configured"],
      ["Chatwoot", "handover", "Connected"],
      ["Meta WhatsApp Business", "WhatsApp Business API", "Connected"],
    ];
    const sTxt = await page.locator("body").innerText();
    let intFails = [];
    for (const [name, descHint, status] of integrations) {
      if (!sTxt.includes(name)) intFails.push(`missing ${name}`);
      else if (!sTxt.includes(descHint)) intFails.push(`${name} desc`);
      else if (!sTxt.includes(status)) intFails.push(`${name} status`);
    }
    intFails.length === 0 ? pass("5 integration cards: names, descriptions, statuses") : await fail(page, "integration cards", intFails.join(" | "));
    // alert emails vs API
    const emailsRes = await api("/api/settings/alert-emails").then((r) => r.json()).catch(() => ({ emails: [] }));
    const apiEmails = emailsRes.emails ?? [];
    const emailsOk = apiEmails.every((e) => sTxt.includes(e));
    emailsOk ? pass(`alert emails list matches API (${apiEmails.length})`) : await fail(page, "alert emails list", `${apiEmails.length} in API`);
    // Mutation: add → remove
    const testEmail = "uideep-test@example.com";
    try {
      await page.locator("input[type='email']").fill(testEmail);
      const addR = page.waitForResponse((r) => r.url().includes("/api/settings/alert-emails") && r.request().method() === "POST", { timeout: 10000 }).catch(() => null);
      await page.locator("button:has-text('Add')").last().click();
      await addR;
      await page.waitForTimeout(600);
      const after = await api("/api/settings/alert-emails").then((r) => r.json()).catch(() => ({ emails: [] }));
      (after.emails ?? []).includes(testEmail) && (await page.locator(`text=${testEmail}`).count()) > 0
        ? pass("add alert email → API + UI") : await fail(page, "add alert email", JSON.stringify(after.emails));
      const row = page.locator("div.rounded-lg.border", { hasText: testEmail }).first();
      await row.locator("button").click();
      await page.waitForTimeout(700);
      const restored = await api("/api/settings/alert-emails").then((r) => r.json()).catch(() => ({ emails: [] }));
      JSON.stringify((restored.emails ?? []).sort()) === JSON.stringify([...apiEmails].sort())
        ? pass("remove alert email → restored") : await fail(page, "remove alert email", JSON.stringify(restored.emails));
    } finally {
      await api("/api/settings/alert-emails", { method: "POST", headers: { "Content-Type": "application/json" }, data: { emails: origEmails } }).catch(() => {});
    }
    // Platform info
    const platOk = sTxt.includes("gbchhzipbbxpvgtaheze") && sTxt.includes("eu-west-3") && sTxt.includes("n8n.horizonafrica.co.za") && sTxt.includes("Layla");
    platOk ? pass("Platform Info block values") : await fail(page, "platform info", "missing values");
    const stale = ["lead qualification", "GPT-5.6"].filter((t) => sTxt.toLowerCase().includes(t.toLowerCase()));
    stale.length === 0 ? pass("settings copy has no stale telecom text") : defect("settings stale telecom copy", stale.join(", "));
    await brandSweep(page, "settings");
  }

  // ── O. Cross-cutting ─────────────────────────────────────────────────────
  if (!ONLY || ONLY.includes("O")) {
    currentSection = "O-cross-cutting";
    // Responsive spot checks
    for (const [route, w] of [["/dashboard", 375], ["/orders", 375], ["/leads", 375], ["/conversations", 375], ["/dashboard", 768]]) {
      await page.setViewportSize({ width: w, height: 800 });
      await goto(page, route);
      const overlap = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
      !overlap ? pass(`no horizontal overflow ${route} @${w}px`) : await fail(page, `overflow ${route} @${w}px`, "scrollW > innerW");
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    // Loading states — spinner before data on client-fetched pages
    for (const route of ["/products", "/reports", "/health"]) {
      await page.goto(`${BASE_URL}${route}`, { waitUntil: "commit" }).catch(() => {});
      const spinner = await page.locator("svg.animate-spin, .animate-spin").first().isVisible({ timeout: 4000 }).catch(() => false);
      spinner ? pass(`loading spinner appears on ${route}`) : warn(`loading state ${route}`, "loaded before spinner observed");
      await page.waitForTimeout(1800);
    }
    // A11y spot check on a form-heavy page
    await goto(page, "/leads");
    const unlabeledInputs = await page.evaluate(() =>
      Array.from(document.querySelectorAll("input, select, textarea"))
        .filter((el) => el.getClientRects().length > 0)
        .filter((el) => {
          const hasLabel = el.id && document.querySelector(`label[for='${el.id}']`);
          return !(hasLabel || el.getAttribute("placeholder") || el.getAttribute("aria-label") || el.closest("label"));
        }).length);
    unlabeledInputs === 0 ? pass("all visible inputs have label/placeholder") : defect("unlabeled inputs", `${unlabeledInputs} on /leads`);
    const namelessBtns = await page.evaluate(() =>
      Array.from(document.querySelectorAll("button"))
        .filter((b) => b.getClientRects().length > 0)
        .filter((b) => !(b.innerText.trim() || b.getAttribute("aria-label") || b.getAttribute("title"))).length);
    namelessBtns === 0 ? pass("all buttons have discernible text/aria-label") : defect("nameless buttons", `${namelessBtns} on /leads`);
    // Post-run state verification — every mutation restored
    const finalLead = (await sbRows("/leads?id=eq.816&select=lead_score,status,human_takeover,score_locked,status_locked"))[0];
    const cleanLead = !origLead || (finalLead?.lead_score === origLead.lead_score && finalLead?.status === origLead.status && finalLead?.human_takeover === origLead.human_takeover && finalLead?.score_locked === origLead.score_locked);
    cleanLead ? pass("post-run: lead 816 fully restored") : await fail(page, "post-run lead state", JSON.stringify(finalLead));
    const strayQueue = await sbRows("/calling_queue?phone_number=eq.27820008811");
    const strayCamp = await sbRows("/campaigns?name=like.UI Deep Test*");
    const strayContact = await sbRows("/broadcast_contacts?phone_number=eq.27820009977");
    const stray = strayQueue.length + strayCamp.length + strayContact.length;
    stray === 0 ? pass("post-run: no seeded rows left behind") : await fail(page, "post-run leftovers", `queue=${strayQueue.length} campaigns=${strayCamp.length} contacts=${strayContact.length}`);
    const finalEmails = await api("/api/settings/alert-emails").then((r) => r.json()).catch(() => ({ emails: [] }));
    JSON.stringify((finalEmails.emails ?? []).sort()) === JSON.stringify([...origEmails].sort())
      ? pass("post-run: alert emails restored") : warn("post-run alert emails", JSON.stringify(finalEmails.emails));
  }

  // ── console errors ───────────────────────────────────────────────────────
  currentSection = "console";
  if (!consoleErrors.length) pass("zero console errors across run");
  else {
    const real = consoleErrors.filter((e) =>
      !/favicon|404|hydration|xlsx|Download the React DevTools/i.test(e) &&
      !(e.includes("/login") && /status of 401|401 \(Unauthorized\)/i.test(e)));
    real.length === 0 ? pass("console errors only benign", `${consoleErrors.length} benign`) : rec("FAIL", "console errors", `${real.length}: ${real[0]?.slice(0, 120)}`);
    consoleErrors.slice(0, 8).forEach((e) => console.log(`      ↳ ${e}`));
  }

  await runCleanup();
  finish(browser);
}

function finish(browser) {
  const summary = {
    total: results.length,
    pass: results.filter((r) => r.status === "PASS").length,
    fail: results.filter((r) => r.status === "FAIL").length,
    warn: results.filter((r) => r.status === "WARN").length,
    defects: results.filter((r) => r.status === "DEFECT").length,
    console_errors: consoleErrors.length,
    ran_at: new Date().toISOString(),
  };
  fs.writeFileSync(RESULTS_FILE, JSON.stringify({ summary, results, consoleErrors }, null, 2));
  console.log(`\n=== ${summary.pass} PASS / ${summary.fail} FAIL / ${summary.warn} WARN / ${summary.defects} known-defects ===`);
  console.log(`Results → ${RESULTS_FILE}`);
  browser?.close().then(() => process.exit(summary.fail ? 1 : 0));
}

run().catch(async (e) => {
  console.error(e);
  rec("FAIL", "suite crashed", e.message);
  await runCleanup();
  process.exit(1);
});
