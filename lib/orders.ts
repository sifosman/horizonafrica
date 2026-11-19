import crypto from "node:crypto";
import { SupabaseClient } from "@supabase/supabase-js";
import {
  createDraftOrder,
  deleteDraftOrder,
  getVariantInventory,
  isShopifyConfigured,
  type DraftOrderResult,
} from "@/lib/shopify";
import { normalizePhone } from "@/lib/phone-utils";
import {
  cancelOrderFollowUps,
  scheduleOrderFollowUps,
} from "@/lib/order-follow-ups";
import { staffAlert } from "@/lib/staff-alerts";
import type { DeliveryMethod, Order, OrderItem } from "@/lib/types";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ITEMS = 50;
const MAX_QTY_PER_ITEM = 99;

// Server-side delivery fee schedule (B13). The caller can only pick a
// published fee — a delivery order may not carry an arbitrary or zero fee.
// Collection is always free. Override via DELIVERY_FEE_CENTS="12000,15000".
const DELIVERY_FEE_OPTIONS_CENTS = (
  process.env.DELIVERY_FEE_CENTS ?? "12000,15000"
)
  .split(",")
  .map((v) => Number(v.trim()))
  .filter((v) => Number.isInteger(v) && v > 0);

export interface CreateOrderItemInput {
  variant_id: number;
  qty: number;
}

export interface CreateOrderInput {
  phone: string;
  items: CreateOrderItemInput[];
  delivery_method: DeliveryMethod;
  delivery_address?: Record<string, unknown> | null;
  delivery_fee_cents?: number;
  customer?: {
    name?: string | null;
    email?: string | null;
  };
}

export type CreateOrderResult =
  | { ok: true; order: Order; duplicate?: boolean }
  | {
      ok: false;
      error:
        | "shopify_not_configured"
        | "invalid_phone"
        | "invalid_items"
        | "invalid_delivery_fee"
        | "invalid_delivery_address"
        | "out_of_stock"
        | "order_failed";
      message: string;
      unavailable?: Record<string, unknown>[];
    };

interface VariantRow {
  id: string;
  shopify_variant_id: number;
  title: string | null;
  sku: string | null;
  price_cents: number | null;
  inventory_qty: number | null;
  inventory_item_id: number | null;
  available: boolean;
  shopify_products:
    | { title: string; handle: string | null; is_active: boolean }
    | { title: string; handle: string | null; is_active: boolean }[]
    | null;
}

function productOf(row: VariantRow) {
  const product = Array.isArray(row.shopify_products)
    ? row.shopify_products[0]
    : row.shopify_products;
  return product ?? { title: "Unknown item", handle: null, is_active: false };
}

function orderLinkTtlHours(): number {
  const parsed = Number(process.env.ORDER_LINK_TTL_HOURS ?? "24");
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 168 ? parsed : 24;
}

function mailingAddress(
  address: Record<string, unknown> | null | undefined,
  customerName: string | null,
  phone: string
): Record<string, string> | undefined {
  if (!address) return undefined;
  const stringField = (keys: string[]) => {
    for (const key of keys) {
      const value = address[key];
      if (typeof value === "string" && value.trim()) return value.trim().slice(0, 120);
    }
    return undefined;
  };
  const nameParts = (customerName ?? "").trim().split(/\s+/).filter(Boolean);
  const mapped: Record<string, string | undefined> = {
    firstName: stringField(["first_name", "firstName"]) ?? nameParts[0],
    lastName:
      stringField(["last_name", "lastName"]) ??
      (nameParts.length > 1 ? nameParts.slice(1).join(" ") : undefined),
    address1: stringField(["address1", "line1", "street", "address"]),
    address2: stringField(["address2", "line2", "suburb", "complex"]),
    city: stringField(["city", "town"]),
    province: stringField(["province", "state"]),
    zip: stringField(["zip", "postal_code", "postalCode", "postcode"]),
    country: stringField(["country"]) ?? "South Africa",
    phone: `+${phone}`,
  };
  const result = Object.fromEntries(
    Object.entries(mapped).filter(([, value]) => Boolean(value))
  ) as Record<string, string>;
  return result.address1 ? result : undefined;
}

function normaliseItems(items: CreateOrderItemInput[]): CreateOrderItemInput[] {
  const byVariant = new Map<number, number>();
  for (const item of items) {
    byVariant.set(item.variant_id, (byVariant.get(item.variant_id) ?? 0) + item.qty);
  }
  return [...byVariant.entries()].map(([variant_id, qty]) => ({ variant_id, qty }));
}

/**
 * Idempotency key for order creation (B1): covers everything that makes the
 * order "the same" plus a 2-minute bucket. A retried n8n node produces the
 * same key and is folded back to the first order; a deliberate repeat order
 * minutes later gets a different key and proceeds.
 */
function orderDedupeKey(
  phone: string,
  items: CreateOrderItemInput[],
  input: CreateOrderInput
): string {
  const canonical = JSON.stringify({
    phone,
    items: [...items].sort((a, b) => a.variant_id - b.variant_id),
    method: input.delivery_method,
    fee: input.delivery_method === "delivery" ? input.delivery_fee_cents ?? 0 : 0,
    address: input.delivery_address ?? null,
  });
  const bucket = Math.floor(Date.now() / 120_000);
  return crypto
    .createHash("sha256")
    .update(`${canonical}|${bucket}`)
    .digest("hex");
}

/**
 * Quantities already committed by other unpaid orders still inside their
 * payment window. Stock is not reserved at link creation, but two open
 * payment links for the same last units are an oversell (B2) — the callers
 * subtract committed stock before accepting, and recheck after insert.
 */
async function pendingOrderRows(
  supabase: SupabaseClient
): Promise<{ id: string; items: OrderItem[]; created_at: string }[]> {
  const cutoff = new Date(
    Date.now() - orderLinkTtlHours() * 60 * 60 * 1000
  ).toISOString();
  const { data } = await supabase
    .from("orders")
    .select("id, items, created_at")
    .eq("status", "pending_payment")
    .eq("order_track", "stock_on_hand")
    .gt("created_at", cutoff)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(1000);
  return (data ?? []) as { id: string; items: OrderItem[]; created_at: string }[];
}

function committedQuantities(
  rows: { id: string; items: OrderItem[] }[],
  excludeOrderId?: string
): Map<number, number> {
  const committed = new Map<number, number>();
  for (const row of rows) {
    if (excludeOrderId && row.id === excludeOrderId) continue;
    for (const item of row.items ?? []) {
      if (typeof item.variant_id !== "number") continue;
      committed.set(
        item.variant_id,
        (committed.get(item.variant_id) ?? 0) + (item.qty ?? 0)
      );
    }
  }
  return committed;
}

/**
 * Post-insert oversell check (B2): pending orders are replayed in creation
 * order; if the orders ahead of this one already consume the live stock, this
 * order is the excess and must be cancelled. The later of two racing
 * submissions always sees the earlier row, so the loser is deterministic.
 */
function oversoldItems(
  pendingRows: { id: string; items: OrderItem[] }[],
  order: Order,
  liveQtyFor: (variantId: number) => number | null
): number[] {
  const oversold: number[] = [];
  for (const item of order.items ?? []) {
    if (typeof item.variant_id !== "number") continue;
    const liveQty = liveQtyFor(item.variant_id);
    if (typeof liveQty !== "number") continue;
    let cumulative = 0;
    let selfEnd = -1;
    for (const row of pendingRows) {
      const qty = (row.items ?? [])
        .filter((i) => i.variant_id === item.variant_id)
        .reduce((sum, i) => sum + (i.qty ?? 0), 0);
      cumulative += qty;
      if (row.id === order.id) {
        selfEnd = cumulative;
        break;
      }
    }
    if (selfEnd > liveQty) oversold.push(item.variant_id);
  }
  return oversold;
}

export async function createOrder(
  supabase: SupabaseClient,
  input: CreateOrderInput
): Promise<CreateOrderResult> {
  if (!isShopifyConfigured()) {
    return {
      ok: false,
      error: "shopify_not_configured",
      message: "Shopify is not configured",
    };
  }

  const phone = normalizePhone(input.phone);
  // Plausible E.164 digits only — a leftover leading 0 or a wrong length would
  // be rejected by Shopify anyway, so fail fast with a 400 instead.
  if (!phone || phone.startsWith("0") || phone.length < 10 || phone.length > 15) {
    return {
      ok: false,
      error: "invalid_phone",
      message: "Phone must be a valid local or international number",
    };
  }
  const items = normaliseItems(input.items);
  if (items.length === 0 || items.length > MAX_ITEMS) {
    return { ok: false, error: "invalid_items", message: "1–50 items are required" };
  }
  if (items.some((item) => !Number.isInteger(item.variant_id) || !Number.isInteger(item.qty) || item.qty < 1 || item.qty > MAX_QTY_PER_ITEM)) {
    return {
      ok: false,
      error: "invalid_items",
      message: `Each item needs a numeric variant_id and quantity 1–${MAX_QTY_PER_ITEM}`,
    };
  }

  // B13: delivery must carry one of the published fees — never R0 and never
  // a caller-invented amount. Collection is always free.
  if (
    input.delivery_method === "delivery" &&
    !DELIVERY_FEE_OPTIONS_CENTS.includes(Math.trunc(input.delivery_fee_cents ?? 0))
  ) {
    return {
      ok: false,
      error: "invalid_delivery_fee",
      message: `Delivery fee must be one of: ${DELIVERY_FEE_OPTIONS_CENTS.map((c) => `R${c / 100}`).join(", ")}`,
    };
  }

  // B1: fold a retried submission back to the order it already created.
  // Checked before any Shopify work so a duplicate costs a single read.
  const dedupeKey = orderDedupeKey(phone, items, input);
  const { data: existingOrder } = await supabase
    .from("orders")
    .select("*")
    .eq("dedupe_key", dedupeKey)
    .maybeSingle();
  if (existingOrder) {
    return { ok: true, order: existingOrder as Order, duplicate: true };
  }

  const { data: lead } = await supabase
    .from("leads")
    .select("id, full_name, email, shopify_customer_id")
    .eq("phone_number", phone)
    .maybeSingle();

  const { data: variantRows, error: variantError } = await supabase
    .from("shopify_variants")
    .select(
      "id, shopify_variant_id, title, sku, price_cents, inventory_qty, inventory_item_id, available, shopify_products!inner(title, handle, is_active)"
    )
    .in(
      "shopify_variant_id",
      items.map((item) => item.variant_id)
    );

  if (variantError) {
    return { ok: false, error: "order_failed", message: variantError.message };
  }

  const variants = new Map(
    ((variantRows ?? []) as VariantRow[]).map((row) => [row.shopify_variant_id, row])
  );
  const missing = items.filter((item) => {
    const row = variants.get(item.variant_id);
    return !row || !productOf(row).is_active;
  });
  if (missing.length) {
    return {
      ok: false,
      error: "invalid_items",
      message: `Unknown or inactive variant(s): ${missing.map((i) => i.variant_id).join(", ")}`,
    };
  }

  const inventoryItemIds = [...new Set(
    items
      .map((item) => variants.get(item.variant_id)?.inventory_item_id)
      .filter((id): id is number => typeof id === "number")
  )];

  let liveInventory = new Map<number, number>();
  try {
    const levels = await getVariantInventory(inventoryItemIds);
    for (const level of levels) {
      if (typeof level.available === "number") {
        liveInventory.set(
          level.inventory_item_id,
          (liveInventory.get(level.inventory_item_id) ?? 0) + level.available
        );
      }
    }
  } catch (err) {
    return {
      ok: false,
      error: "order_failed",
      message: `Could not revalidate live Shopify stock: ${err instanceof Error ? err.message : "unknown error"}`,
    };
  }

  // B2: stock committed by other open payment links counts against
  // availability — unpaid does not mean unclaimed. Subtracting it here is
  // the fast path; the post-insert recheck below catches the race where two
  // submissions both pass this check before either row exists.
  const pendingBefore = await pendingOrderRows(supabase);
  const committed = committedQuantities(pendingBefore);

  const unavailable: Record<string, unknown>[] = [];
  const orderItems: OrderItem[] = [];
  for (const item of items) {
    const variant = variants.get(item.variant_id)!;
    const product = productOf(variant);
    const liveQty =
      variant.inventory_item_id !== null && liveInventory.has(variant.inventory_item_id)
        ? liveInventory.get(variant.inventory_item_id)!
        : variant.inventory_qty;
    const sellableQty =
      typeof liveQty === "number"
        ? liveQty - (committed.get(item.variant_id) ?? 0)
        : liveQty;

    if (typeof sellableQty === "number" && item.qty > sellableQty) {
      unavailable.push({
        variant_id: item.variant_id,
        product_title: product.title,
        variant_title: variant.title,
        requested: item.qty,
        available: Math.max(sellableQty, 0),
      });
      continue;
    }
    if (sellableQty === null && !variant.available) {
      unavailable.push({
        variant_id: item.variant_id,
        product_title: product.title,
        variant_title: variant.title,
        requested: item.qty,
        available: 0,
      });
      continue;
    }

    orderItems.push({
      variant_id: item.variant_id,
      product_title: product.title,
      variant_title: variant.title,
      sku: variant.sku,
      qty: item.qty,
      price_cents: variant.price_cents,
    });
  }

  if (unavailable.length) {
    return {
      ok: false,
      error: "out_of_stock",
      message: "One or more items no longer have enough stock",
      unavailable,
    };
  }

  const customerName =
    input.customer?.name?.trim() || lead?.full_name || null;
  const customerEmail =
    input.customer?.email?.trim() || lead?.email || null;
  const deliveryFee =
    input.delivery_method === "delivery"
      ? Math.max(0, Math.trunc(input.delivery_fee_cents ?? 0))
      : 0;
  const shippingAddress =
    input.delivery_method === "delivery"
      ? mailingAddress(input.delivery_address, customerName, phone)
      : undefined;
  if (input.delivery_method === "delivery" && !shippingAddress) {
    return {
      ok: false,
      error: "invalid_delivery_address",
      message: "A delivery address with a street address is required",
    };
  }
  const subtotalCents = orderItems.reduce(
    (sum, item) => sum + (item.price_cents ?? 0) * item.qty,
    0
  );
  const orderId = crypto.randomUUID();

  let draft: DraftOrderResult;
  try {
    draft = await createDraftOrder(
      items.map((item) => ({
        variant_id: item.variant_id,
        quantity: item.qty,
        requires_shipping: input.delivery_method === "delivery",
      })),
      {
        phone: `+${phone}`,
        ...(customerEmail ? { email: customerEmail } : {}),
      },
      `Layla WhatsApp order ${orderId}`,
      {
        customAttributes: [{ key: "layla_order_id", value: orderId }],
        tags: ["layla", "whatsapp", "stock_on_hand"],
        ...(input.delivery_method === "delivery"
          ? {
              shippingAddress,
              ...(deliveryFee > 0
                ? { shippingLine: { title: "Delivery", price: deliveryFee / 100 } }
                : {}),
            }
          : {}),
      }
    );
  } catch (err) {
    return {
      ok: false,
      error: "order_failed",
      message: `Could not create Shopify draft order: ${err instanceof Error ? err.message : "unknown error"}`,
    };
  }

  const orderRow = {
    id: orderId,
    phone_number: phone,
    lead_id: lead?.id ?? null,
    customer_name: customerName,
    customer_email: customerEmail,
    shopify_draft_order_id: draft.id,
    order_track: "stock_on_hand" as const,
    items: orderItems,
    subtotal_cents: subtotalCents,
    delivery_fee_cents: deliveryFee,
    total_cents: Math.round(Number(draft.total_price) * 100),
    currency: "ZAR",
    delivery_method: input.delivery_method,
    delivery_address: input.delivery_address ?? null,
    payment_link: draft.invoice_url,
    status: "pending_payment" as const,
    dedupe_key: dedupeKey,
  };

  const { data: order, error: insertError } = await supabase
    .from("orders")
    .insert(orderRow)
    .select("*")
    .single();

  // A unique dedupe_key collision means a concurrent retry won the insert
  // race (B1). Fold back to its order; the Shopify draft we just made is
  // dead weight — delete it so the customer can't pay a phantom link.
  if (insertError?.code === "23505") {
    try {
      await deleteDraftOrder(draft.id);
    } catch (cleanupError) {
      console.error("[orders] draft-order cleanup failed:", cleanupError);
    }
    const { data: existing } = await supabase
      .from("orders")
      .select("*")
      .eq("dedupe_key", dedupeKey)
      .maybeSingle();
    if (existing) {
      return { ok: true, order: existing as Order, duplicate: true };
    }
  }

  if (insertError || !order) {
    try {
      await deleteDraftOrder(draft.id);
    } catch (cleanupError) {
      console.error("[orders] draft-order cleanup failed:", cleanupError);
    }
    return {
      ok: false,
      error: "order_failed",
      message: insertError?.message ?? "Failed to persist order",
    };
  }

  // Post-insert oversell recheck (B2): pending orders replayed in creation
  // order — if the links created ahead of this one already consume the live
  // stock, this order is the excess. Cancel it, kill the draft so the
  // payment link dies, and alert staff. The later of two racing submissions
  // always sees the earlier row, so the loser is deterministic.
  const pendingAfter = await pendingOrderRows(supabase);
  const liveQtyFor = (variantId: number): number | null => {
    const variant = variants.get(variantId);
    if (!variant) return null;
    return variant.inventory_item_id !== null &&
      liveInventory.has(variant.inventory_item_id)
      ? liveInventory.get(variant.inventory_item_id)!
      : variant.inventory_qty;
  };
  const oversold = oversoldItems(pendingAfter, order as Order, liveQtyFor);
  if (oversold.length) {
    await supabase
      .from("orders")
      .update({ status: "cancelled" })
      .eq("id", order.id);
    await supabase.from("order_events").insert({
      order_id: order.id,
      event: "oversell_cancelled",
      detail: { variant_ids: oversold, shopify_draft_order_id: draft.id },
    });
    try {
      await deleteDraftOrder(draft.id);
    } catch (cleanupError) {
      console.error("[orders] oversold draft-order cleanup failed:", cleanupError);
    }
    await staffAlert(
      "oversell",
      `Order ${order.id} oversold variant(s) ${oversold.join(", ")} — ` +
        `payment link was created for stock already committed by earlier unpaid orders; order cancelled`,
      { phone, leadId: lead?.id ?? null, context: { order_id: order.id } }
    );
    return {
      ok: false,
      error: "out_of_stock",
      message: "One or more items no longer have enough stock",
      unavailable: oversold.map((variant_id) => ({
        variant_id,
        available: 0,
      })),
    };
  }

  await supabase.from("order_events").insert([
    {
      order_id: order.id,
      event: "stock_revalidated",
      detail: { inventory_item_ids: inventoryItemIds, items: orderItems },
    },
    {
      order_id: order.id,
      event: "created",
      detail: {
        shopify_draft_order_id: draft.id,
        shopify_draft_order_name: draft.name,
        inventory_reserved: false,
      },
    },
  ]);

  if (lead?.id) {
    await supabase
      .from("leads")
      .update({ order_track: "stock_on_hand" })
      .eq("id", lead.id);
  }

  // Queue the unpaid-order nudge sequence (M6): first nudge at
  // created_at + FOLLOWUP_HOURS[0], subsequent steps handled by the cron.
  await scheduleOrderFollowUps(supabase, order as Order);

  return { ok: true, order: order as Order };
}

export interface MarkPaidInput {
  internalOrderId?: string | null;
  draftOrderId?: number | null;
  shopifyOrderId?: number | null;
  shopifyOrderNumber?: string | null;
  paidAt?: string | null;
  payload?: Record<string, unknown>;
}

export type MarkPaidResult =
  | { matched: false }
  | { matched: true; alreadyPaid: boolean; order: Order };

function numericId(value: unknown): number | null {
  const text = String(value ?? "");
  const match = text.match(/\d+/);
  return match ? Number(match[0]) : null;
}

/** Extract every identifier Shopify might send back on an orders/paid payload. */
export function paidOrderIdentifiers(payload: Record<string, unknown>): MarkPaidInput {
  const noteAttributes = [
    ...(Array.isArray(payload.note_attributes) ? payload.note_attributes : []),
    ...(Array.isArray(payload.custom_attributes) ? payload.custom_attributes : []),
  ];
  const attr = noteAttributes.find(
    (entry) =>
      entry.key === "layla_order_id" ||
      entry.name === "layla_order_id"
  );

  // Matching is deliberately strict (B8/B9): only the layla_order_id custom
  // attribute set at draft creation, the real draft_order_id, or a previously
  // recorded shopify_order_id may match. A UUID pasted into the free-text
  // customer note or digits in source_identifier must NOT mark an order paid.
  return {
    internalOrderId:
      typeof attr?.value === "string" && UUID_REGEX.test(attr.value) ? attr.value : null,
    draftOrderId:
      numericId(payload.draft_order_id) ??
      numericId((payload.draft_order as Record<string, unknown> | undefined)?.id),
    shopifyOrderId: numericId(payload.id),
    shopifyOrderNumber:
      typeof payload.name === "string"
        ? payload.name
        : payload.order_number != null
          ? String(payload.order_number)
          : null,
    paidAt:
      typeof payload.processed_at === "string"
        ? payload.processed_at
        : typeof payload.created_at === "string"
          ? payload.created_at
          : null,
    payload,
  };
}

async function matchOrder(
  supabase: SupabaseClient,
  input: Pick<MarkPaidInput, "internalOrderId" | "draftOrderId" | "shopifyOrderId">
): Promise<Order | null> {
  let order: Order | null = null;
  if (input.internalOrderId && UUID_REGEX.test(input.internalOrderId)) {
    const { data } = await supabase
      .from("orders")
      .select("*")
      .eq("id", input.internalOrderId)
      .maybeSingle();
    order = (data as Order | null) ?? null;
  }
  if (!order && input.draftOrderId) {
    const { data } = await supabase
      .from("orders")
      .select("*")
      .eq("shopify_draft_order_id", input.draftOrderId)
      .maybeSingle();
    order = (data as Order | null) ?? null;
  }
  if (!order && input.shopifyOrderId) {
    const { data } = await supabase
      .from("orders")
      .select("*")
      .eq("shopify_order_id", input.shopifyOrderId)
      .maybeSingle();
    order = (data as Order | null) ?? null;
  }
  return order;
}

export async function markOrderPaid(
  supabase: SupabaseClient,
  input: MarkPaidInput
): Promise<MarkPaidResult> {
  const order = await matchOrder(supabase, input);

  if (!order) return { matched: false };
  if (order.status === "paid") {
    return { matched: true, alreadyPaid: true, order };
  }

  // Shopify says what it means: if the payload carries a financial_status
  // other than "paid", the money is not actually in — do not mark paid (B6).
  const financialStatus = input.payload?.financial_status;
  if (typeof financialStatus === "string" && financialStatus !== "paid") {
    await supabase.from("order_events").insert({
      order_id: order.id,
      event: "payment_ignored",
      detail: { financial_status: financialStatus, shopify_order_id: input.shopifyOrderId },
    });
    return { matched: true, alreadyPaid: true, order };
  }

  // Terminal-state orders must not silently flip to paid (B7): a cancelled or
  // handed-to-orders order that Shopify reports paid needs a human, not a
  // status overwrite.
  if (order.status === "cancelled" || order.status === "handed_to_orders") {
    await supabase.from("order_events").insert({
      order_id: order.id,
      event: "paid_terminal_ignored",
      detail: {
        previous_status: order.status,
        shopify_order_id: input.shopifyOrderId,
        shopify_order_number: input.shopifyOrderNumber,
      },
    });
    await staffAlert(
      "paid_on_terminal_order",
      `orders/paid received for order ${order.id} in '${order.status}' — ` +
        `status left unchanged; verify payment manually`,
      { phone: order.phone_number, leadId: order.lead_id ?? null, context: { order_id: order.id } }
    );
    return { matched: true, alreadyPaid: true, order };
  }

  const paidAt = input.paidAt ?? new Date().toISOString();
  const { data: updated, error } = await supabase
    .from("orders")
    .update({
      status: "paid",
      paid_at: paidAt,
      shopify_order_id: input.shopifyOrderId ?? order.shopify_order_id,
      shopify_order_number:
        input.shopifyOrderNumber ?? order.shopify_order_number,
    })
    .eq("id", order.id)
    .neq("status", "paid")
    .select("*")
    .maybeSingle();

  if (error) throw new Error(error.message);

  const paidOrder = (updated as Order | null) ?? order;
  if (!updated) {
    return { matched: true, alreadyPaid: true, order: paidOrder };
  }

  await supabase.from("order_events").insert({
    order_id: order.id,
    event: "paid",
    detail: {
      shopify_order_id: input.shopifyOrderId ?? null,
      shopify_order_number: input.shopifyOrderNumber ?? null,
      paid_after_expiry: order.status === "expired" || undefined,
      payload: input.payload ?? null,
    },
  });

  // A payment that arrives after the link expired is real money but may not
  // be honourable (stock may be gone) — flag it for staff, don't silently
  // treat it like an on-time payment (B4).
  if (order.status === "expired") {
    await staffAlert(
      "paid_after_expiry",
      `Payment received for EXPIRED order ${order.id} ` +
        `(${order.shopify_order_number ?? input.shopifyOrderNumber ?? "no order #"}) — ` +
        `verify stock and refund or fulfil manually`,
      { phone: order.phone_number, leadId: order.lead_id ?? null, context: { order_id: order.id } }
    );
  }

  // If Shopify's total differs from the order total, someone edited the draft
  // or applied a discount — flag the mismatch (B5).
  const paidTotalCents =
    typeof input.payload?.total_price === "string"
      ? Math.round(Number(input.payload.total_price) * 100)
      : null;
  if (
    paidTotalCents !== null &&
    Number.isFinite(paidTotalCents) &&
    order.total_cents != null &&
    paidTotalCents !== order.total_cents
  ) {
    await supabase.from("order_events").insert({
      order_id: order.id,
      event: "paid_amount_mismatch",
      detail: { expected_cents: order.total_cents, paid_cents: paidTotalCents },
    });
    await staffAlert(
      "paid_amount_mismatch",
      `Order ${order.id} paid R${(paidTotalCents / 100).toFixed(2)} ` +
        `but expected R${((order.total_cents ?? 0) / 100).toFixed(2)} — check for edited draft or discount`,
      { phone: order.phone_number, leadId: order.lead_id ?? null, context: { order_id: order.id } }
    );
  }

  await cancelOrderFollowUps(supabase, order.id);

  return { matched: true, alreadyPaid: false, order: paidOrder };
}

/**
 * orders/cancelled (B11): a Shopify-side cancellation must reflect on the
 * Layla order — otherwise it stays 'paid' and keeps counting as revenue.
 * Cancelling a paid order always alerts staff (money was taken).
 */
export async function markOrderCancelled(
  supabase: SupabaseClient,
  input: MarkPaidInput
): Promise<MarkPaidResult> {
  const order = await matchOrder(supabase, input);
  if (!order) return { matched: false };
  if (order.status === "cancelled") {
    return { matched: true, alreadyPaid: true, order };
  }

  const wasPaid = order.status === "paid";
  const { data: updated, error } = await supabase
    .from("orders")
    .update({
      status: "cancelled",
      shopify_order_id: input.shopifyOrderId ?? order.shopify_order_id,
      shopify_order_number: input.shopifyOrderNumber ?? order.shopify_order_number,
    })
    .eq("id", order.id)
    .neq("status", "cancelled")
    .select("*")
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!updated) return { matched: true, alreadyPaid: true, order };

  await supabase.from("order_events").insert({
    order_id: order.id,
    event: "cancelled",
    detail: {
      previous_status: order.status,
      shopify_order_id: input.shopifyOrderId ?? null,
      cancelled_at: input.paidAt ?? new Date().toISOString(),
    },
  });
  await cancelOrderFollowUps(supabase, order.id);

  if (wasPaid) {
    await staffAlert(
      "paid_order_cancelled",
      `Paid order ${order.id} (${order.shopify_order_number ?? "no order #"}) ` +
        `was cancelled in Shopify — refund may be needed`,
      { phone: order.phone_number, leadId: order.lead_id ?? null, context: { order_id: order.id } }
    );
  }
  return { matched: true, alreadyPaid: false, order: updated as Order };
}

/**
 * refunds/create (B11): a refunded order is no longer revenue. Mark it
 * cancelled so reports don't overstate, and alert staff — a refund usually
 * means someone has to do something (restock, message the customer).
 */
export async function markOrderRefunded(
  supabase: SupabaseClient,
  input: MarkPaidInput
): Promise<MarkPaidResult> {
  const order = await matchOrder(supabase, input);
  if (!order) return { matched: false };

  await supabase.from("order_events").insert({
    order_id: order.id,
    event: "refunded",
    detail: { shopify_order_id: input.shopifyOrderId ?? null, payload: input.payload ?? null },
  });

  if (order.status !== "cancelled") {
    const wasPaid = order.status === "paid";
    const { data: updated } = await supabase
      .from("orders")
      .update({ status: "cancelled" })
      .eq("id", order.id)
      .neq("status", "cancelled")
      .select("*")
      .maybeSingle();
    if (updated) {
      await cancelOrderFollowUps(supabase, order.id);
    }
    await staffAlert(
      "order_refunded",
      `Order ${order.id} (${order.shopify_order_number ?? "no order #"}) ` +
        `was refunded in Shopify${wasPaid ? " — money must be returned" : ""}`,
      { phone: order.phone_number, leadId: order.lead_id ?? null, context: { order_id: order.id } }
    );
    return { matched: true, alreadyPaid: false, order: (updated as Order | null) ?? order };
  }
  return { matched: true, alreadyPaid: true, order };
}

export interface CreateImportedOrderInput {
  phone: string;
  item_description: string;
  notes?: string | null;
  customer?: {
    name?: string | null;
    email?: string | null;
  };
}

export type CreateImportedOrderResult =
  | { ok: true; order: Order }
  | { ok: false; error: "invalid_phone" | "invalid_item" | "order_failed"; message: string };

/**
 * Imported/online order track (scope freeze §4.4): the customer wants an item
 * that is ordered in rather than held in stock. Layla explains the 6-week
 * lead time + 50% deposit terms, confirms intent, and n8n hands the enquiry
 * to orders@easternwearbykersh.com. No Shopify draft order or payment link
 * is created — the order lands directly in 'handed_to_orders' for the team.
 */
export async function createImportedOrder(
  supabase: SupabaseClient,
  input: CreateImportedOrderInput
): Promise<CreateImportedOrderResult> {
  const phone = normalizePhone(input.phone);
  if (!phone || phone.startsWith("0") || phone.length < 10 || phone.length > 15) {
    return {
      ok: false,
      error: "invalid_phone",
      message: "Phone must be a valid local or international number",
    };
  }

  const description = (input.item_description ?? "").replace(/\x00/g, "").trim();
  if (!description || description.length > 2000) {
    return {
      ok: false,
      error: "invalid_item",
      message: "item_description is required (max 2000 chars)",
    };
  }

  const notes =
    typeof input.notes === "string" && input.notes.trim()
      ? input.notes.replace(/\x00/g, "").trim().slice(0, 4000)
      : null;

  const { data: lead } = await supabase
    .from("leads")
    .select("id, full_name, email")
    .eq("phone_number", phone)
    .maybeSingle();

  const customerName =
    input.customer?.name?.trim() || lead?.full_name || null;
  const customerEmail =
    input.customer?.email?.trim() || lead?.email || null;

  const { data: order, error: insertError } = await supabase
    .from("orders")
    .insert({
      phone_number: phone,
      lead_id: lead?.id ?? null,
      customer_name: customerName,
      customer_email: customerEmail,
      order_track: "imported",
      items: [
        {
          variant_id: null,
          product_title: description,
          variant_title: null,
          sku: null,
          qty: 1,
          price_cents: null,
        },
      ],
      delivery_fee_cents: 0,
      currency: "ZAR",
      status: "handed_to_orders",
    })
    .select("*")
    .single();

  if (insertError || !order) {
    return {
      ok: false,
      error: "order_failed",
      message: insertError?.message ?? "Failed to persist order",
    };
  }

  await supabase.from("order_events").insert({
    order_id: order.id,
    event: "handed_to_orders",
    detail: {
      item_description: description,
      notes,
      handover_target: "orders@easternwearbykersh.com",
      terms: "6-week lead time + 50% deposit",
    },
  });

  if (lead?.id) {
    await supabase
      .from("leads")
      .update({ order_track: "imported" })
      .eq("id", lead.id);
  }

  return { ok: true, order: order as Order };
}

/** Expire unpaid links past ORDER_LINK_TTL_HOURS (default 24). */
export async function expireStaleOrders(
  supabase: SupabaseClient
): Promise<{ expired: number }> {
  const cutoff = new Date(
    Date.now() - orderLinkTtlHours() * 60 * 60 * 1000
  ).toISOString();
  const { data: stale, error } = await supabase
    .from("orders")
    .select("id")
    .eq("status", "pending_payment")
    .lt("created_at", cutoff)
    .limit(500);

  if (error) throw new Error(error.message);
  let expired = 0;
  for (const row of stale ?? []) {
    const { data } = await supabase
      .from("orders")
      .update({ status: "expired" })
      .eq("id", row.id)
      .eq("status", "pending_payment")
      .select("id")
      .maybeSingle();
    if (!data) continue;
    expired++;
    await supabase.from("order_events").insert({
      order_id: row.id,
      event: "expired",
      detail: { cutoff },
    });
    await cancelOrderFollowUps(supabase, row.id);
  }
  return { expired };
}
