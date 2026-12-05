#!/usr/bin/env node
/**
 * Eastern Wear — FULL SYSTEM TEST
 *
 * One command that exercises every aspect of the Eastern Wear platform by
 * running each EW test suite in dependency-safe order and aggregating the
 * results into a single report.
 *
 * EW suites only — legacy Horizon Africa suites (campaign-response,
 * client-simulation, ui-dashboard, ai-conversation, live-campaign, etc.)
 * are intentionally NOT included: they test the retired telecom system.
 *
 * Coverage map:
 *   cutover   → env/config audit, telecom-residue scan, rollback artifacts,
 *               Meta template status, Shopify connectivity, prompt files
 *   ui        → every dashboard page, auth flow, EW branding sweep,
 *               responsive layouts, console errors (Playwright)
 *   uideep    → field-level DB-vs-UI fidelity + safe interactions
 *               (lead edit, takeover, contacts, queue, campaign draft,
 *               alert emails — all reverted; ~150 checks)
 *   api       → route auth/401s, session CRUD, RLS anon-access denial,
 *               schema columns, dedupe constraints, export formats
 *   orders    → stock-on-hand order flow: validation, live stock check,
 *               Shopify draft order + invoice link, paid webhook, replay
 *   handover  → imported orders, human takeover flag→UI→webhook context,
 *               release flow, reports track split
 *   followups → order payment nudges (+4/+12/+20h cadence), cron sending,
 *               stop conditions, Shopify→broadcast contact sync
 *   gap       → webhook idempotency/status callbacks, orders API filters,
 *               notifications, settings, health, reports correctness
 *   break     → adversarial: STOP variants, dup messages, oversell, replay
 *               storms, stub-failure resilience (self-contained :3300)
 *   ai        → Layla conversation quality via live n8n+OpenRouter
 *               (auto-skipped while the EW workflow is inactive)
 *
 * Usage:
 *   node --env-file=.env.local tests/ew-system-test.mjs
 *   node --env-file=.env.local tests/ew-system-test.mjs --headed
 *   node --env-file=.env.local tests/ew-system-test.mjs --only=orders,gap
 *   node --env-file=.env.local tests/ew-system-test.mjs --skip=ai,break
 *   node --env-file=.env.local tests/ew-system-test.mjs --with-sync
 *
 * Safety: every suite cleans its own rows. Nothing sends real customer
 * messages — the break suite stubs Meta; order/m6 use throwaway numbers.
 * Report → tests/ew-system-results.json
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
  }
}
loadEnvFile(path.join(process.cwd(), ".env.local"));

const BASE_URL = process.env.TEST_TARGET || "http://localhost:3000";
const RESULTS_FILE = path.join(process.cwd(), "tests", "ew-system-results.json");

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const ONLY = arg("only")?.split(",").map((s) => s.trim());
const SKIP = new Set((arg("skip") ?? "").split(",").filter(Boolean));
const HEADED = process.argv.includes("--headed");
const WITH_SYNC = process.argv.includes("--with-sync");
const WITH_AI = process.argv.includes("--with-ai");

// ── stage definitions ────────────────────────────────────────────────────────

/** Parse helpers for each suite's results-JSON shape. */
const parseSummary = (keys) => (data) => ({
  pass: data?.summary?.[keys.pass] ?? 0,
  fail: data?.summary?.[keys.fail] ?? 0,
  warn: data?.summary?.[keys.warn] ?? 0,
});
const parseStatusArray = (held) => (data) => {
  const rows = Array.isArray(data?.results) ? data.results : [];
  const isPass = (s) => held ? s === held : s === "PASS";
  return {
    pass: rows.filter((r) => isPass(r.status)).length,
    fail: rows.filter((r) => held ? r.status === "BROKE" : r.status === "FAIL").length,
    warn: rows.filter((r) => ["WARN", "SKIP", "DEFECT"].includes(r.status)).length,
  };
};

const STAGES = [
  {
    id: "cutover",
    name: "Environment, config & cutover readiness",
    file: "tests/ew-cutover-check.mjs",
    resultsFile: "tests/ew-cutover-results.json",
    parse: parseSummary({ pass: "pass", fail: "fail", warn: "warn" }),
    timeout: 4 * 60_000,
  },
  {
    id: "ui",
    name: "Dashboard UI — all pages, branding, responsive",
    file: "tests/ew-ui-test.mjs",
    args: HEADED ? [] : ["--headless"],
    resultsFile: "tests/ew-ui-results.json",
    parse: parseSummary({ pass: "pass", fail: "fail", warn: "warn" }),
    timeout: 10 * 60_000,
  },
  {
    id: "uideep",
    name: "Deep UI components — field-level fidelity + interactions",
    file: "tests/ew-ui-components-test.mjs",
    args: HEADED ? [] : ["--headless"],
    resultsFile: "tests/ew-ui-components-results.json",
    parse: parseSummary({ pass: "pass", fail: "fail", warn: "warn" }),
    timeout: 20 * 60_000,
  },
  {
    id: "api",
    name: "API auth, RLS & DB integrity",
    file: "tests/ew-api-test.mjs",
    args: WITH_SYNC ? [] : ["--skip-sync"],
    resultsFile: "tests/ew-api-results.json",
    parse: parseSummary({ pass: "pass", fail: "fail", warn: "warn" }),
    timeout: 12 * 60_000,
  },
  {
    id: "orders",
    name: "Stock-on-hand order flow (Shopify live)",
    file: "tests/order-flow-test.mjs",
    resultsFile: "tests/order-flow-results.json",
    parse: parseStatusArray(),
    timeout: 8 * 60_000,
  },
  {
    id: "handover",
    name: "Imported orders + human takeover",
    file: "tests/m4-imported-handover-test.mjs",
    resultsFile: "tests/m4-imported-handover-results.json",
    parse: parseStatusArray(),
    timeout: 10 * 60_000,
  },
  {
    id: "followups",
    name: "Payment nudges + broadcast sync",
    file: "tests/m6-followups-broadcast-test.mjs",
    resultsFile: "tests/m6-followups-results.json",
    parse: (data) => ({
      pass: data?.summary?.passed ?? 0,
      fail: data?.summary?.failed ?? 0,
      warn: data?.summary?.warned ?? 0,
    }),
    timeout: 10 * 60_000,
  },
  {
    id: "gap",
    name: "Webhooks, filters, notifications, reports",
    file: "tests/ew-gap-test.mjs",
    resultsFile: "tests/ew-gap-results.json",
    parse: parseSummary({ pass: "pass", fail: "fail", warn: "warn" }),
    timeout: 8 * 60_000,
  },
  {
    id: "break",
    name: "Adversarial break-it suite (self-contained :3300)",
    file: "tests/ew-break-test.mjs",
    resultsFile: "tests/ew-break-results.json",
    parse: (data) => ({
      pass: data?.summary?.held ?? 0,
      fail: data?.summary?.broke ?? 0,
      warn: (data?.summary?.skip ?? 0) + (data?.summary?.error ?? 0),
    }),
    timeout: 18 * 60_000,
  },
  {
    id: "ai",
    name: "Layla AI conversation quality (needs active EW workflow)",
    file: "tests/ew-conversation-test.mjs",
    resultsFile: "tests/ew-conversation-results.json",
    parse: parseStatusArray(),
    timeout: 15 * 60_000,
    precheck: "ewWorkflow",
  },
];

// ── helpers ──────────────────────────────────────────────────────────────────

function run(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--env-file=.env.local", cmd, ...args], {
      cwd: process.cwd(),
      env: { ...process.env, TEST_TARGET: BASE_URL },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; process.stdout.write(d); });
    child.stderr.on("data", (d) => { out += d; process.stderr.write(d); });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ code: null, timedOut: true, out });
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut: false, out });
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: null, timedOut: false, out: out + String(e) });
    });
  });
}

async function ewWorkflowActive() {
  const url = process.env.N8N_WEBHOOK_URL;
  if (!url) return { ok: false, reason: "N8N_WEBHOOK_URL not set" };
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(8000),
    });
    const text = (await res.text()).slice(0, 300);
    if (res.status === 404 || /not registered/i.test(text)) {
      return { ok: false, reason: "EW n8n workflow is inactive (pre-cutover)" };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: `n8n unreachable: ${e.message}` };
  }
}

// ── main ─────────────────────────────────────────────────────────────────────

const summary = { stages: [], started_at: new Date().toISOString() };
let totalPass = 0, totalFail = 0, totalWarn = 0, skipped = 0;

console.log(`=== Eastern Wear FULL SYSTEM TEST ===`);
console.log(`Target: ${BASE_URL} · ${STAGES.length} stages\n`);

// Pre-flight: dev server must be up
try {
  const r = await fetch(`${BASE_URL}/login`, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
} catch (e) {
  console.error(`✖ Dev server not reachable at ${BASE_URL} — start it first (npm run dev). ${e.message}`);
  process.exit(2);
}

for (const stage of STAGES) {
  if (ONLY && !ONLY.includes(stage.id)) { summary.stages.push({ id: stage.id, status: "skipped", reason: "--only" }); skipped++; continue; }
  if (SKIP.has(stage.id)) { summary.stages.push({ id: stage.id, status: "skipped", reason: "--skip" }); skipped++; continue; }
  if (!fs.existsSync(path.join(process.cwd(), stage.file))) {
    summary.stages.push({ id: stage.id, status: "skipped", reason: `missing ${stage.file}` }); skipped++; continue;
  }
  if (stage.id === "ai" && !WITH_AI) {
    const probe = await ewWorkflowActive();
    if (!probe.ok) {
      summary.stages.push({ id: stage.id, status: "skipped", reason: probe.reason });
      skipped++;
      console.log(`\n─── ${stage.id}: ${stage.name} ───\n  ⊘ skipped — ${probe.reason}\n`);
      continue;
    }
  }

  console.log(`\n─── ${stage.id}: ${stage.name} ───`);
  const t0 = Date.now();
  const resFile = path.join(process.cwd(), stage.resultsFile);
  const priorMtime = fs.existsSync(resFile) ? fs.statSync(resFile).mtimeMs : 0;

  const { code, timedOut } = await run(stage.file, stage.args ?? [], stage.timeout);
  const secs = ((Date.now() - t0) / 1000).toFixed(0);

  let counts = { pass: 0, fail: 0, warn: 0 };
  let status = "crash";
  if (timedOut) {
    status = "timeout";
  } else if (fs.existsSync(resFile) && fs.statSync(resFile).mtimeMs > priorMtime) {
    try {
      counts = stage.parse(JSON.parse(fs.readFileSync(resFile, "utf8")));
      status = counts.fail > 0 ? "fail" : "pass";
    } catch {
      status = code === 0 ? "pass" : "crash";
    }
  } else {
    status = code === 0 ? "pass" : "crash";
  }

  totalPass += counts.pass; totalFail += counts.fail; totalWarn += counts.warn;
  const icon = { pass: "✅", fail: "❌", timeout: "⏱", crash: "💥", skipped: "⊘" }[status];
  console.log(`\n${icon} ${stage.id}: ${counts.pass} pass / ${counts.fail} fail / ${counts.warn} warn (${secs}s)`);
  summary.stages.push({ id: stage.id, name: stage.name, status, ...counts, seconds: Number(secs) });
}

summary.finished_at = new Date().toISOString();
summary.totals = { pass: totalPass, fail: totalFail, warn: totalWarn, skipped_stages: skipped };
fs.writeFileSync(RESULTS_FILE, JSON.stringify(summary, null, 2));

console.log(`\n${"═".repeat(60)}`);
console.log(`EW SYSTEM RESULT: ${totalPass} pass / ${totalFail} fail / ${totalWarn} warn · ${skipped} stage(s) skipped`);
for (const s of summary.stages) {
  const line = s.status === "skipped"
    ? `  ⊘ ${s.id.padEnd(10)} skipped — ${s.reason}`
    : `  ${s.status === "pass" ? "✅" : "❌"} ${s.id.padEnd(10)} ${s.pass}p/${s.fail}f/${s.warn}w (${s.seconds}s)`;
  console.log(line);
}
console.log(`Report → ${RESULTS_FILE}`);
process.exit(totalFail > 0 ? 1 : 0);
