-- Eastern Wear break-it fixes (tests/ew-break-findings.md)
--
-- orders.dedupe_key         → atomic idempotency on order creation (B1)
-- orders.paid_notified_at   → orders/paid confirmation delivery marker (B10)
-- broadcast_history.dedupe_key → atomic double-submit guard on broadcasts (C3)
-- follow_ups.attempts       → send-retry counter for payment reminders (D2)

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS dedupe_key text;

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS paid_notified_at timestamptz;

ALTER TABLE public.broadcast_history
  ADD COLUMN IF NOT EXISTS dedupe_key text;

ALTER TABLE public.follow_ups
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;

-- Keys embed a coarse time bucket, so only concurrent/near-immediate
-- duplicate submissions collide; a legitimate repeat order minutes later
-- gets a different key. Partial index keeps historical NULL rows exempt.
CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_dedupe_key
  ON public.orders (dedupe_key)
  WHERE dedupe_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_broadcast_history_dedupe_key
  ON public.broadcast_history (dedupe_key)
  WHERE dedupe_key IS NOT NULL;

-- handover_events.action: allow the stale-takeover marker written by the
-- webhook's alertOnStaleTakeover (D7). Without it the dedupe insert fails
-- and the staff alert never fires.
ALTER TABLE public.handover_events
  DROP CONSTRAINT IF EXISTS handover_events_action_check;

ALTER TABLE public.handover_events
  ADD CONSTRAINT handover_events_action_check
  CHECK (action IN ('takeover','release','stale_takeover_alert'));
