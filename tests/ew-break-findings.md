# Eastern Wear — Break-It Findings

**Run:** 18 Nov 2026 · `tests/ew-break-test.mjs` · branch `eastern-wear/phase1`
**Result:** 35 broke · 10 held · 0 skipped · 0 test errors (45 automated tests, Modules A–G)
**Raw results:** `tests/ew-break-results.json` (gitignored)

All tests ran on an isolated local server whose n8n, Meta and alert URLs
pointed at a local stub. No WhatsApp message was sent and Layla was not
invoked. Test data used synthetic phones and was removed afterwards
(verified: zero residual rows, Shopify test drafts deleted).

Not yet classified as defect vs change request for `pilot-issues.md` — that
is a scope-freeze call for Hussain/Asif.

## Checked outside the suite

| # | Finding | Evidence |
|---|---|---|
| E3 | **Production accepts unsigned and wrongly-signed WhatsApp webhooks.** Anyone who knows the URL can post fake customer messages (trigger Layla replies to any number, or forge a STOP). | Unsigned POST and a POST with a bad signature to `dashboard.horizonafrica.co.za/api/whatsapp-webhook` both returned 200. Enforcement is a pending cutover-runbook item. |
| D3 | **The follow-ups cron runs once a day at 09:00.** Reminders designed for +4h fire up to 23h late, and expiry only happens at 09:00. | n8n workflow "Follow-ups Daily Trigger" (`YcEUNe5qVam06kps`), active, daily 09:00. |

## Fix before go-live (compliance, money, wrong-customer messaging)

| # | Finding | Evidence from run |
|---|---|---|
| A1, A2 | STOP is only honoured for phones with an active campaign enrolment. A normal Eastern Wear customer who sends STOP is not opted out. The EW n8n workflow does not write the opt-out list either. | No `opt_out_list` row in both cases |
| A5 | Only an exact "STOP"-style message counts. "Stop.", "STOP!!", "stop please", "Unsubscribe me" are all ignored. | 8 of 8 variants missed |
| A3 | Lead follow-ups are sent to opted-out phones (no opt-out check). | 1 send to an opted-out phone |
| A7 | An opt-out stored as `079…` instead of `2779…` is ignored. | Reminder sent |
| A8, G1 | Broadcasts read contacts and the opt-out list without paging, so both cap at 1,000 rows. Groups over 1,000 are silently cut, and opt-outs beyond the first 1,000 are not applied. | 1,000 of 1,200 sent with no warning; 5 opted-out contacts messaged |
| E1, E2 | Only the first message of the first entry in a webhook is processed by the app. Batched messages (Meta does batch) lose STOP detection, campaign detection and dedup for the rest. | STOP in second message ignored; second customer's enrolment untouched |
| D1 | With defaults, reminders 2 and 3 can never send: the order expires at 24h, before the +24h reminder. Combined with D3, most orders get one reminder or none. | Order expired, step 2 cancelled |
| B1 | No idempotency on order creation. A retry (the n8n node retries on failure) creates a second order and payment link. | Orders 78 and 79 from one submission |
| B2 | Oversell: two customers got payment links for the same remaining stock; no staff alert. *Decision 18 Nov: must raise a staff alert.* | Both 201, 0 alerts |
| B4 | Expired order paid later is marked paid with no staff alert. *Decision 18 Nov: not auto-honoured, alert staff.* | Final status `paid`, 0 alerts |
| B10 | If n8n is down when `orders/paid` first arrives, the Shopify retry is treated as "already paid" and the confirmation is never sent. | 0 successful notifications after retry |
| C1 | Overlapping cron runs send the same lead follow-up repeatedly (no claim step). | 5 sends from 5 parallel runs |
| C3 | Two identical broadcast submissions both send. | 6 sends to 3 contacts |
| D5 | Payment reminders are sent while a human agent owns the conversation. | Reminder sent during takeover |

## Fix soon (silent failures)

| # | Finding | Evidence from run |
|---|---|---|
| B11 | Refunds and cancellations in Shopify are not handled; the order stays `paid` and counts as revenue. | Status still `paid` |
| B7 | `orders/paid` flips cancelled and handed-to-orders orders to paid. | Both became `paid` |
| D2 | One failed reminder send ends the sequence: no retry, no next step. | `failed`, no step 2 |
| E12 | Meta delivery failures (e.g. 131050 opted out of marketing) never reach `follow_ups`; the next reminder stays queued. | Step 1 `sent`, step 2 `pending` |
| D7 | Human takeover never expires. A 30-day-old takeover still silences Layla with no alert. | Flag still true, 0 alerts |
| E5 | No timeout on the forward to n8n; the webhook hangs as long as n8n does. | Waited 21s |
| C5 | Duplicate deliveries arriving in parallel all reach n8n (dedup is check-then-write). | 5 forwards for one message id |
| G2 | One non-text phone value in a bulk import crashes the whole import. | HTTP 500 |
| G4 | `0027…` numbers are stored as a second contact. | Two rows for one number |
| B13 | A delivery order with a R0 fee is accepted; the fee is whatever the caller sends. Needs a business rule (is free delivery ever valid?). | 201, total R120 |

## Hardening (lower likelihood or needs a decision)

| # | Finding | Note |
|---|---|---|
| B5 | Paid amount is not compared to the order total. | Only reachable through a discount code or an edited draft |
| B6 | `financial_status` is not checked. | Shopify only sends `orders/paid` when paid, so low risk |
| B8, B9 | An unrelated Shopify order can match a Layla order through a UUID in its note or digits in `source_identifier`. | Requires knowing the id / a numeric collision |
| D6 | A customer with two unpaid orders gets two reminder sequences. | May be acceptable |
| F3 | A logged-in dashboard user can change any row directly through Supabase (marked an order paid, deleted an opt-out record). | By design of the current single-role RLS; accept or add roles |
| F5 | The leads-export search text is spliced into the database filter, so extra conditions can be injected. | Caller is already authenticated with full read access, so no extra data is exposed today |
| F9 | The handover endpoint creates a lead for any digit string (e.g. `1`). | Needs the app secret or a session |

## Held

A4 (order reminders respect opt-out), A6 (STOP via button), C2 (order
reminder claim), C6 (retry after n8n failure), C7 (parallel paid webhooks),
C9 (takeover toggle race), E6 (n8n 500 surfaces and alerts; the message
itself is only recoverable through Meta's retry), E9 (unusual message
types), F1 (49 route/method pairs reject anonymous calls), F2 (23 tables
closed to the anon key).

## Not yet built or run

- Module H (dependency failure), Module I (headed dashboard misuse), Module J (live Layla).
- From Modules A–G: A9, A10, B3, B12, B14–B17, C4, C8, C10, C11, D4, D8–D11, E7, E8, E10, E11, F4 (health is authenticated — confirmed by reading the route), F6–F8, F10–F12, G3, G5–G10.

## How to re-run

```bash
node --env-file=.env.local tests/ew-break-test.mjs            # all modules
node --env-file=.env.local tests/ew-break-test.mjs --module=A,D
node --env-file=.env.local tests/ew-break-test.mjs --skip-shopify
```

The suite starts its own server on port 3300 and a stub on 4010, and
refuses to call the cron if real due follow-ups or stale orders exist.
