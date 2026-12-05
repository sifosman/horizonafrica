import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { detectAndMarkCampaignResponse, extractInboundMessages } from "@/lib/campaign-detection";
import { classifyResponse } from "@/lib/classification";
import { extractStatusUpdates, recordDeliveryFailures, recordDeliveryStatuses } from "@/lib/delivery-status";
import { getHumanTakeover } from "@/lib/handover";
import { staffAlert } from "@/lib/staff-alerts";
import { createServiceClient } from "@/lib/supabase/service";

const VERIFY_TOKEN = process.env.META_VERIFY_TOKEN;
const N8N_WEBHOOK_URL =
  process.env.N8N_WEBHOOK_URL ?? "https://n8n.horizonafrica.co.za/webhook/whatsapp-webhook";
const N8N_ERROR_WEBHOOK_URL =
  process.env.N8N_ERROR_WEBHOOK_URL ??
  "https://n8n.horizonafrica.co.za/webhook/webhook-proxy-error";

async function sendErrorAlert(error: string) {
  try {
    await fetch(N8N_ERROR_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        error,
        source: "Vercel Webhook Proxy",
        timestamp: new Date().toISOString(),
      }),
    });
  } catch {
    // Silent fail - don't block the response
  }
}

/**
 * Verify Meta's X-Hub-Signature-256 header (HMAC-SHA256 of the raw body signed
 * with the app secret). Returns null when META_APP_SECRET is not configured —
 * verification is impossible, so the request is allowed through (soft mode).
 * Returns true/false once configured.
 */
function verifyMetaSignature(rawBody: string, header: string | null): boolean | null {
  const secret = process.env.META_APP_SECRET;
  if (!secret) return null;
  if (!header?.startsWith("sha256=")) return false;
  const expected =
    "sha256=" + crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(header);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Claim an inbound wamid BEFORE processing. inbound_webhook_messages.wamid is
 * the primary key, so a concurrent duplicate delivery loses the insert race
 * and is acked without reprocessing (C5). The marker is deleted again if the
 * downstream forward fails, so a genuine Meta retry still reprocesses (C6).
 * Returns "claimed" | "duplicate" | "unavailable" (dedup table unreachable —
 * process anyway, no worse than before).
 */
async function claimDelivery(
  wamid: string,
  phone: string
): Promise<"claimed" | "duplicate" | "unavailable"> {
  try {
    const { error } = await createServiceClient()
      .from("inbound_webhook_messages")
      .insert({ wamid, phone_number: phone });
    if (!error) return "claimed";
    if (error.code === "23505") return "duplicate";
    return "unavailable";
  } catch {
    return "unavailable";
  }
}

async function releaseClaims(wamids: string[]) {
  if (!wamids.length) return;
  try {
    await createServiceClient()
      .from("inbound_webhook_messages")
      .delete()
      .in("wamid", wamids);
  } catch {
    // A marker left behind means a Meta retry gets deduped — log and move on
    console.error(`[webhook] failed to release ${wamids.length} dedup markers`);
  }
}

/** Alert staff once when a takeover older than TAKEOVER_STALE_HOURS still
 * silences Layla while the customer keeps writing (D7). Deduped via a
 * handover_events 'stale_takeover_alert' row per takeover. */
async function alertOnStaleTakeover(phone: string) {
  const staleHours = Number(process.env.TAKEOVER_STALE_HOURS ?? "72");
  if (!Number.isFinite(staleHours) || staleHours <= 0) return;
  const info = await getHumanTakeover(phone);
  if (!info.takeover || !info.at) return;
  const ageMs = Date.now() - new Date(info.at).getTime();
  if (ageMs < staleHours * 60 * 60 * 1000) return;

  const supabase = createServiceClient();
  const { data: already } = await supabase
    .from("handover_events")
    .select("id")
    .eq("action", "stale_takeover_alert")
    .eq("phone_number", phone)
    .gte("created_at", info.at)
    .limit(1)
    .maybeSingle();
  if (already) return;

  await supabase.from("handover_events").insert({
    phone_number: phone,
    lead_id: info.leadId,
    action: "stale_takeover_alert",
    actor: info.by ?? "system",
  });
  await staffAlert(
    "stale_takeover",
    `Customer ${phone} is still messaging but a human takeover by ` +
      `${info.by ?? "unknown"} is ${Math.round(ageMs / 3600000)}h old — ` +
      `release it or reply manually`,
    { phone, leadId: info.leadId }
  );
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const mode = searchParams.get("hub.mode");
  const token = searchParams.get("hub.verify_token");
  const challenge = searchParams.get("hub.challenge");

  if (mode === "subscribe" && token === VERIFY_TOKEN) {
    return new NextResponse(challenge, {
      status: 200,
      headers: { "Content-Type": "text/plain" },
    });
  }

  return NextResponse.json({ error: "Forbidden" }, { status: 403 });
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.text();
    const contentType = request.headers.get("content-type") || "application/json";

    // --- Signature verification ------------------------------------------------
    // Meta signs every webhook delivery. Verification only runs once
    // META_APP_SECRET is configured; rejections additionally require
    // META_WEBHOOK_ENFORCE_SIGNATURE=true so we can soft-launch and confirm
    // Meta's signatures verify before enforcing.
    const sigValid = verifyMetaSignature(body, request.headers.get("x-hub-signature-256"));
    if (sigValid === false) {
      const enforce = process.env.META_WEBHOOK_ENFORCE_SIGNATURE === "true";
      await sendErrorAlert(
        enforce
          ? "Rejected webhook POST: invalid X-Hub-Signature-256"
          : "Webhook POST failed X-Hub-Signature-256 check (soft mode — request allowed)"
      );
      if (enforce) {
        return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
      }
    }

    const parsed = (() => {
      try {
        return JSON.parse(body);
      } catch {
        return null;
      }
    })();

    // Meta batches: one delivery can carry several entries, each with several
    // messages from different customers. Every message is claimed, detected
    // and classified individually (E1/E2).
    const inboundMessages = parsed ? extractInboundMessages(parsed) : [];

    // --- Idempotency -----------------------------------------------------------
    // Meta retries webhook deliveries on non-2xx/timeouts. Claim each wamid
    // atomically first: parallel duplicate deliveries lose the insert race
    // and are acked without reprocessing (C5). Claims are released again if
    // the n8n forward fails, so a real Meta retry can still reprocess (C6).
    const newMessages: typeof inboundMessages = [];
    const claimedWamids: string[] = [];
    for (const inbound of inboundMessages) {
      if (!inbound.metaMessageId) {
        newMessages.push(inbound);
        continue;
      }
      const claim = await claimDelivery(inbound.metaMessageId, inbound.phoneNumber);
      if (claim === "duplicate") continue;
      if (claim === "claimed") claimedWamids.push(inbound.metaMessageId);
      newMessages.push(inbound);
    }

    // Meta reports delivery outcomes asynchronously via status callbacks on
    // this same webhook (sent/delivered/read/failed). Update the originating
    // campaign interaction / broadcast message / order follow-up so delivery
    // and read-rate metrics reflect reality, persist failures for visibility,
    // and alert staff on failures — otherwise they are silently marked as sent.
    const statuses = parsed ? extractStatusUpdates(parsed) : [];
    if (statuses.length > 0) {
      try {
        await recordDeliveryStatuses(statuses);
        const failures = await recordDeliveryFailures(statuses);
        for (const f of failures) {
          await sendErrorAlert(
            `WhatsApp delivery failed to ${f.recipient_phone}: ` +
              `[${f.error_code}] ${f.error_title} — ${f.error_message}`
          );
        }
      } catch {
        // Status logging must never block forwarding
      }
    }

    if (inboundMessages.length > 0 && newMessages.length === 0) {
      return NextResponse.json({ ok: true, duplicate: true });
    }

    // Campaign enrolment detection: if this is an inbound message from a
    // customer enrolled in an active campaign, mark them as 'responded' and
    // record the inbound interaction. This stops further campaign messages.
    // Then run intent classification on the response.
    // The message is still forwarded to n8n for the normal sales flow.
    for (const inbound of newMessages) {
      try {
        const detection = await detectAndMarkCampaignResponse(
          inbound.phoneNumber,
          inbound.messageBody,
          inbound.metaMessageId,
          inbound.messageType
        );
        if (detection && !detection.stop_detected && inbound.messageBody) {
          // Auto-classify the response (keyword-first, AI fallback)
          // STOP replies are already handled as opt-out — skip classification,
          // and empty bodies are not real replies.
          try {
            await classifyResponse(
              inbound.messageBody,
              detection.campaign_id,
              detection.enrolment_id,
              detection.phone_number
            );
          } catch {
            // Classification failure should not block n8n forwarding
          }
        }
      } catch {
        // Detection failure must not block forwarding
      }
    }

    // Status-only callbacks carry no customer message — they've been
    // recorded above, so ack Meta now instead of forwarding. Each delivery
    // receipt forwarded to n8n would burn a workflow execution that has no
    // inbound message to process.
    if (parsed && inboundMessages.length === 0 && statuses.length > 0) {
      return NextResponse.json({ ok: true, status_callback: true });
    }

    // Human handover (§4.6): when a team member owns this conversation, flag
    // it in the forwarded payload so the n8n workflow skips Layla's reply.
    // The flag rides inside the Meta body as a top-level extension key — the
    // workflow reads body._layla_context.human_takeover.
    let forwardBody = body;
    const firstInbound = newMessages[0] ?? null;
    if (parsed && firstInbound) {
      try {
        const takeover = await getHumanTakeover(firstInbound.phoneNumber);
        parsed._layla_context = {
          human_takeover: takeover.takeover,
          message_type: firstInbound.messageType,
          meta_message_id: firstInbound.metaMessageId,
        };
        forwardBody = JSON.stringify(parsed);
        if (takeover.takeover) {
          await alertOnStaleTakeover(firstInbound.phoneNumber);
        }
      } catch {
        // Context lookup failed — forward the original body untouched
      }
    }

    // Meta expects an ack within seconds — a hung n8n must not hold this
    // request open until the platform timeout (E5). On timeout/5xx the claims
    // are released so Meta's retry reprocesses, and staff are alerted.
    let response: Response;
    try {
      response = await fetch(N8N_WEBHOOK_URL, {
        method: "POST",
        headers: {
          // forwardBody is always a JSON string (either the original Meta body or
          // the re-serialized payload with _layla_context). Label it as JSON even
          // when the inbound request was mislabeled — n8n parses body by
          // content-type, and a text/plain label would leave it as an unparsed
          // string that downstream nodes silently drop.
          "Content-Type": parsed ? "application/json" : contentType,
        },
        body: forwardBody,
        signal: AbortSignal.timeout(10_000),
      });
    } catch (forwardErr) {
      await releaseClaims(claimedWamids);
      throw forwardErr;
    }

    const responseText = await response.text();
    if (!response.ok) {
      await releaseClaims(claimedWamids);
      await sendErrorAlert(`n8n returned HTTP ${response.status} - ${responseText.substring(0, 500)}`);
    }

    return new NextResponse(responseText || null, {
      status: response.status,
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : "Unknown error";
    await sendErrorAlert(`Failed to reach n8n: ${errorMsg}`);
    return NextResponse.json({ error: "Forwarding failed" }, { status: 502 });
  }
}

export const runtime = "nodejs";
