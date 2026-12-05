# n8n Credential Rotation Checklist

**Why now:** several live secrets are hardcoded in n8n HTTP node headers and have
appeared in session transcripts/logs. They should be treated as exposed and
rotated before or during cutover, then moved into **managed n8n credentials**
(Header Auth) so they never appear in workflow JSON again.

**How to read this:** each credential below lists (a) where to rotate it at the
source, (b) every place it must then be updated, (c) how to verify.

---

## Credential inventory — which workflows hold which secrets

| Workflow | ID | Status | Secrets in node headers |
|---|---|---|---|
| Horizon Africa – Inbound AI Lead Qualification | `kW4ELXolGnYx2AvB` | active (rollback) | Supabase service-role, Meta token, OpenRouter key, Chatwoot token |
| Eastern Wear – Layla Inbound AI | `XrSnS0xF2bKZPSq1` | **active** (live) | Supabase service-role, Meta token, OpenRouter key, Chatwoot token |
| Layla Follow-up Sender | `Jz1na3ZFwZG1V0Vq` | inactive | Supabase service-role, Meta token |
| Eastern Wear – Layla Follow-up Sender | `6910G5ugptqI0pHC` | inactive | Supabase service-role, Meta token |
| Missed Message Recovery | `PvCdg60gkRYVxYOf` | active | Supabase service-role |
| Webhook Health Monitor | `ytA7xBbvP6ubsY12` | active | Supabase service-role, Meta token |
| Chatwoot Handover Sync | `patLFfQOIDwaJDB5` | active | `APP_SECRET` |
| Follow-ups Trigger | `YcEUNe5qVam06kps` | active | `APP_SECRET` |
| Eastern Wear – Order Paid Notification | `kcmhDMWS9GX3DwY8` | active | Meta token, Brevo API key |
| Campaign Sequence Engine Trigger | `rOGNKmgeCRikitAe` | inactive (telecom) | `APP_SECRET` |

> Update this table if workflows are added/removed — `get_workflow_details` on
> each workflow and grep node headers for `Authorization`, `apikey`,
> `api-key`, `api_access_token`.

---

## 1. Meta System User access token (`EAAO…`)

**Used in:** Send WhatsApp Reply / product-card / template-send HTTP nodes in
workflows `kW4ELXolGnYx2AvB`, `XrSnS0xF2bKZPSq1`, `6910G5ugptqI0pHC`,
`Jz1na3ZFwZG1V0Vq`, `ytA7xBbvP6ubsY12`, `kcmhDMWS9GX3DwY8`. Also Vercel env
`META_ACCESS_TOKEN`.

- [ ] Meta Business Settings → System Users → "Horizon Africa" system user →
      **Generate new token** (same WABA + `whatsapp_business_messaging`,
      `whatsapp_business_management` scopes). A new token does **not**
      invalidate the old one immediately — revoke after cutover is stable.
- [ ] Create an n8n **Header Auth** credential ("Meta WhatsApp token") and swap
      every send node's auth to it — removes the token from workflow JSON.
- [ ] Update Vercel `META_ACCESS_TOKEN` + local `.env.local`, redeploy.
- [ ] Verify: send `hello_world` template to a test number; check
      `subscribed_apps` via Health Monitor execution.
- [ ] Revoke the old token (System Users → revoke) once everything is green.

## 2. Brevo API key (`xkeysib-…`)

**Used in:** `kcmhDMWS9GX3DwY8` Send Staff Alert; error-notification nodes in
inbound workflows.

- [ ] Brevo → SMTP & API → API Keys → generate new key.
- [ ] Update every `api-key` header (or move to a managed n8n credential).
- [ ] Verify: trigger `kcmhDMWS9GX3DwY8` with an empty-phone payload — staff
      email leg still fires? (Use a payload with a phone but no order match if
      you want the email but not the WhatsApp — check Build Messages first.)
- [ ] Delete the old key in Brevo.

## 3. Supabase service-role JWT (`eyJ…`)

**Used in:** ~20 HTTP nodes across six workflows (`apikey` + `Authorization`
headers) — see inventory table. Also Vercel `SUPABASE_SERVICE_ROLE_KEY`.
**This exact value appeared in transcript output — rotate first.**

- [ ] Supabase Dashboard → Project Settings → API → **service_role → Roll/Rotate**
      (needs project owner). ⚠️ Invalidates the old key — do all downstream
      updates in the same window.
- [ ] Update every HTTP node's `apikey`/`Authorization` headers (or a shared
      Header Auth credential).
- [ ] Update Vercel `SUPABASE_SERVICE_ROLE_KEY` + `.env.local`, redeploy.
- [ ] Verify: `GET /rest/v1/products?limit=1` with the new key → 200; run one
      n8n execution per active workflow; Health Monitor execution succeeds.

## 4. OpenRouter API key (`sk-or-…`)

**Used in:** Call OpenRouter API nodes in both inbound workflows. Possibly
Vercel `OPENROUTER_API_KEY`.

- [ ] openrouter.ai → Keys → create new key (set a credit limit).
- [ ] Update both workflows' Authorization headers; update Vercel if present.
- [ ] Verify: one manual inbound execution completes the OpenRouter call
      (check node output for HTTP 200 + choices[]).
- [ ] Delete the old key.

## 5. Chatwoot API token

**Used in:** handover-related nodes (inbound workflows, Chatwoot Handover
Sync). Earlier flagged as present in local git history — rotated or not, treat
as exposed.

- [ ] Chatwoot → Profile/Agent settings → regenerate the API access token (per
      agent) or create a dedicated automation agent.
- [ ] Update workflow nodes; check the Chatwoot→n8n webhook subscription still
      fires on conversation assignment.
- [ ] Verify: assign a test conversation in Chatwoot → `/api/handover` flips
      `human_takeover`; unassign/resolve → releases.

## 6. `APP_SECRET` (shared app↔n8n secret)

**Used in:** Follow-ups Trigger, Chatwoot Handover Sync, Campaign Sequence
Trigger, order-create/imported calls from EW workflows. Vercel `APP_SECRET`.

- [ ] Generate a new random secret (`openssl rand -hex 32`).
- [ ] Update Vercel `APP_SECRET` **first**, redeploy.
- [ ] Update every n8n node's Bearer header in the same window (mismatch
      window = 401s).
- [ ] Update `.env.local`.
- [ ] Verify: `POST /api/follow-ups/cron` with new secret → 200; with old → 401.

## 7. Shopify client secret (`SHOPIFY_CLIENT_SECRET`)

**Used in:** Vercel env only (token grant + webhook HMAC fallback). Not in n8n.
Rotating it breaks the OAuth grant AND webhook signature verification
simultaneously — only rotate if actually exposed.

- [ ] Shopify Dev Dashboard → app → rotate client secret.
- [ ] Update Vercel `SHOPIFY_CLIENT_SECRET` + `.env.local`, redeploy
      (in-flight webhook deliveries signed with the old secret will 401 until
      redeploy — Shopify retries cover the gap).
- [ ] Verify: signed probe via `tests/ew-post-deploy-check.mjs` section P2.

## 8. Shopify Theme Access token (`shpat_…` — flagged earlier)

- [ ] Shopify admin → Themes → Theme Access app → **revoke** the exposed token.
      Only needed for theme editing; re-issue when M8 theme install happens.

---

## After rotation

- [ ] Re-export affected workflows to `n8n/workflows/*.json` and confirm the
      redaction scan passes (`tests/ew-cutover-check.mjs` §I3).
- [ ] Re-run `tests/ew-post-deploy-check.mjs` — all P1/P2/P5 checks green.
- [ ] One live inbound test message → Layla replies (proves Meta + OpenRouter +
      Supabase chain).
- [ ] Delete/clear any transcripts, logs, or exports still containing the old
      secret values where feasible.
