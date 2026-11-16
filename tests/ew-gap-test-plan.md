# Eastern Wear — Gap Coverage Test Plan

**Date:** 13 Nov 2026 · **Suite:** `tests/ew-gap-test.mjs`
**Scope:** things the existing ~400 tests do NOT cover. Excludes: real
WhatsApp sends, Meta delivery outcomes, live AI replies (OpenRouter 402),
Shopify UI/liquid checks.

## Defect found while scoping (fix before running)

`lib/orders.ts:expireStaleOrders()` is **dead code** — no route calls it.
`pending_payment` orders never expire, so stale orders never lose their
payment link and their follow-ups are never cancelled via the expiry path.

**Fix:** call `expireStaleOrders(supabase)` inside `POST /api/follow-ups/cron`
(alongside `sendFollowUps`/`sendOrderFollowUps`, same auth, same cadence).

## Module A — Stale-order expiry (requires the fix)

| # | Test |
|---|---|
| A1 | `pending_payment` order older than TTL (24h default) + pending follow_ups → cron → status `expired`, `expired` order_event, follow_ups cancelled |
| A2 | Fresh `pending_payment` order (younger than TTL) → cron → still `pending_payment` |
| A3 | `paid` order older than TTL → cron → untouched |
| A4 | Second cron run → already-expired order not re-expired (no duplicate event) |

## Module B — Paid-webhook matching edge cases

| # | Test |
|---|---|
| B1 | Two `pending_payment` orders for the SAME phone → `orders/paid` carrying `layla_order_id` marks only the correct order paid |
| B2 | Payload with `draft_order_id` only (no UUID attribute/note) → still matches via draft id |
| B3 | `orders/paid` for an order that doesn't exist → 200, `matched:false`, no order/event rows mutated |
| B4 | `orders/paid` for a foreign website order (no layla attributes at all) → no internal order touched |

## Module C — Orders API depth

| # | Test |
|---|---|
| C1 | `?status=paid` returns only paid orders |
| C2 | `?track=imported` returns only imported-track orders |
| C3 | `?search=<phone fragment>` matches customer phone |
| C4 | `?status=bogus` / `?track=bogus` → 400 |

## Module D — WhatsApp webhook idempotency & status edges

| # | Test |
|---|---|
| D1 | Same inbound `wamid` posted twice → 2nd returns `{duplicate:true}`, exactly one `campaign_interactions`/conversation row |
| D2 | Payload with `messages` AND `statuses` together → forwarded (not treated as status-only) and status recorded |
| D3 | Status callback for a wamid seeded in `broadcast_messages` → `broadcast_messages.status` moves pending→delivered |
| D4 | Status callback for unknown wamid → 200, no rows, no error |
| D5 | Status-only payload → `{ok:true,status_callback:true}` (post-change behavior lock-in) |

## Module E — Broadcast integrity (no sends)

| # | Test |
|---|---|
| E1 | Bulk-import: invalid phones dropped, in-payload dupes deduped, re-import upserts instead of duplicating |
| E2 | Re-import over a manually opted-out contact preserves `opt_in=false` |
| E3 | Contacts-template XLSX downloads AND parses (XLSX.read → `Contact Name`/`Phone Number` columns) |
| E4 | Second `sync-shopify` run creates zero duplicate contacts (idempotent) |

## Module F — Notifications, settings, health

| # | Test |
|---|---|
| F1 | `/api/notifications` reflects seeded data: HOT lead, due follow-up, escalation flag → correct notification types present |
| F2 | Follow-up marked sent disappears from notifications |
| F3 | `/api/settings/alert-emails` POST→GET roundtrip persists |
| F4 | `/api/health` authed → response shape contains component checks |

## Module G — Shopify webhook depth

| # | Test |
|---|---|
| G1 | `products/create` for a NEW product → row appears in `shopify_products` + variants |
| G2 | `customers/update` changing phone → `shopify_customers` row updated, lead link re-evaluated |
| G3 | Same `x-shopify-webhook-id` delivered twice → second acked without reprocessing (unique index) |
| G4 | `customers/create` for phone matching an existing lead → `leads.shopify_customer_id` set |

## Module H — Reports correctness (seeded data)

| # | Test |
|---|---|
| H1 | Seeded `handover_events` → `/api/reports` handover counts rise |
| H2 | Seeded opt-out row → opt-out counts reflect it |
| H3 | Order with follow_ups sent→paid → follow-up conversion metric counts it |

**~34 tests.** Cleanup: all seeded rows deleted at end; only synthetic
phones (`2779990xxxx`) used; no messages leave the local webhook proxy.
