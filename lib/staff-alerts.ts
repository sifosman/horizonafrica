import { createServiceClient } from "@/lib/supabase/service";
import { normalizePhone } from "@/lib/phone-utils";

const N8N_ERROR_WEBHOOK_URL =
  process.env.N8N_ERROR_WEBHOOK_URL ??
  "https://n8n.horizonafrica.co.za/webhook/webhook-proxy-error";

/**
 * Raise a staff alert: posts to the n8n error/alert webhook (which routes to
 * the team's alert channel) and records a staff_alerts row. Used for events
 * that need a human — oversells, payments on expired/cancelled orders,
 * stale takeovers, repeated reminder failures. Best-effort: alerting must
 * never break the flow it reports on.
 */
export async function staffAlert(
  alertType: string,
  detail: string,
  opts: { phone?: string | null; leadId?: number | null; context?: Record<string, unknown> } = {}
): Promise<void> {
  const phone = opts.phone ? normalizePhone(opts.phone) : null;

  try {
    await fetch(N8N_ERROR_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        error: `[${alertType}] ${detail}`,
        source: "staff-alert",
        alert_type: alertType,
        phone_number: phone,
        context: opts.context ?? null,
        timestamp: new Date().toISOString(),
      }),
    });
  } catch {
    // Alert delivery failing must not block the caller
  }

  try {
    await createServiceClient()
      .from("staff_alerts")
      .insert({
        phone_number: phone ?? "system",
        lead_id: opts.leadId ?? null,
        alert_type: alertType,
      });
  } catch {
    // Row is a courtesy copy — the webhook alert above is the real channel
  }
}
