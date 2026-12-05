import { SupabaseClient } from "@supabase/supabase-js";
import { normalizePhone } from "@/lib/phone-utils";

/**
 * Shared opt-out helpers. The global opt_out_list stores normalised phones,
 * but rows may exist in legacy formats ("079…", "+27…") — every check must
 * compare all stored variants, and every write must store the normalised
 * form (A7).
 */

/** All the digit formats a phone might be stored under in opt_out_list. */
export function optOutPhoneVariants(phone: string): string[] {
  const normalized = normalizePhone(phone);
  if (!normalized) return [];
  const variants = new Set<string>([normalized, `+${normalized}`]);
  if (normalized.startsWith("27")) {
    variants.add(`0${normalized.slice(2)}`);
    variants.add(`00${normalized}`);
  }
  return [...variants];
}

/** True when the phone is on the global opt-out list (any stored format). */
export async function isPhoneOptedOut(
  supabase: SupabaseClient,
  phone: string
): Promise<boolean> {
  const variants = optOutPhoneVariants(phone);
  if (!variants.length) return false;
  const { data } = await supabase
    .from("opt_out_list")
    .select("id")
    .in("phone_number", variants)
    .limit(1)
    .maybeSingle();
  return Boolean(data);
}

/** Record a phone on the global opt-out list (normalised, idempotent). */
export async function recordOptOut(
  supabase: SupabaseClient,
  phone: string,
  reason: string,
  sourceCampaignId?: string | null
): Promise<void> {
  const normalized = normalizePhone(phone);
  if (!normalized) return;
  await supabase.from("opt_out_list").upsert(
    {
      phone_number: normalized,
      reason,
      ...(sourceCampaignId ? { source_campaign_id: sourceCampaignId } : {}),
    },
    { onConflict: "phone_number" }
  );
}

/**
 * Load the whole opt-out list as a Set of normalised phones. PostgREST caps
 * a single response at ~1,000 rows, so this pages — an unpaged read silently
 * stops honouring opt-outs beyond the first 1,000 rows (A8).
 */
export async function loadOptedOutPhones(
  supabase: SupabaseClient
): Promise<Set<string>> {
  const opted = new Set<string>();
  const pageSize = 1000;
  for (let from = 0; ; from += pageSize) {
    const { data } = await supabase
      .from("opt_out_list")
      .select("phone_number")
      .range(from, from + pageSize - 1);
    const rows = data ?? [];
    for (const row of rows) {
      const phone = normalizePhone(row.phone_number ?? "");
      if (phone) opted.add(phone);
    }
    if (rows.length < pageSize) break;
  }
  return opted;
}
