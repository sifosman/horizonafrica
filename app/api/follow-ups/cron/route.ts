import { NextRequest, NextResponse } from "next/server";
import { sendFollowUps } from "@/lib/follow-ups";
import { sendOrderFollowUps } from "@/lib/order-follow-ups";
import { expireStaleOrders } from "@/lib/orders";
import { createServiceClient } from "@/lib/supabase/service";

export async function POST(request: NextRequest) {
  const authHeader = request.headers.get("authorization");
  const cronSecret = process.env.CRON_SECRET;
  const appSecret = process.env.APP_SECRET;

  if (!cronSecret && !appSecret) {
    return NextResponse.json(
      { error: "Neither CRON_SECRET nor APP_SECRET is configured" },
      { status: 500 }
    );
  }

  const isAuth =
    (cronSecret && authHeader === `Bearer ${cronSecret}`) ||
    (appSecret && authHeader === `Bearer ${appSecret}`);

  if (!isAuth) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Unpaid links older than ORDER_LINK_TTL_HOURS (default 24) are dead —
  // expire them BEFORE sending due reminders so a stale order doesn't get
  // one last nudge moments before it expires.
  const supabase = createServiceClient();
  const { expired } = await expireStaleOrders(supabase);

  const result = await sendFollowUps();
  const orderResult = await sendOrderFollowUps();

  return NextResponse.json({
    ...result,
    order_follow_ups: orderResult,
    orders_expired: expired,
  });
}
