# Horizon Africa — AI System Handover

**Exported:** 16 November 2026
**Contents:** the two AI components from the Horizon Africa (Telkom fibre)
dashboard, packaged for reference/porting.

## Files

| File | What it is |
|---|---|
| `horizon-inbound-ai-workflow.json` | Live export of the n8n workflow **"Horizon Africa - Inbound AI Lead Qualification"** (id `kW4ELXolGnYx2AvB`, version `257277af`). 43 nodes. |
| `classification.ts` | Source of the campaign-response classifier (`lib/classification.ts`) from the dashboard codebase. |

## How the pieces fit

1. **Inbound flow (n8n JSON).** Meta posts WhatsApp events to the dashboard's
   `/api/whatsapp-webhook`, which forwards them to this workflow's webhook
   (`/webhook/whatsapp-webhook`). The workflow fetches conversation history,
   product catalogue and lead record from Supabase, builds an OpenRouter
   request, calls the reply model, fact-checks the answer with a second
   verification model, sends the WhatsApp reply, upserts the lead and logs
   the conversation. Escalations go to Chatwoot + email; failures raise an
   error alert.
   - Reply model: `openai/gpt-5.6-sol` (via OpenRouter)
   - Verification model ("Jev"): `typesafe/jev-1.13`
   - Human-takeover branch short-circuits the AI when `human_takeover` is set.

2. **Campaign classifier (classification.ts).** When a contact replies to a
   campaign message, the dashboard first tries keyword rules (interested /
   callback / not-interested / needs-information / opted-out), then falls
   back to an OpenRouter model (`openai/gpt-4o-mini` via `OPENROUTER_MODEL`).
   Results update the enrolment, lead record and calling queue; `STOP`
   writes to the global opt-out list.

## Importing the workflow into n8n

Settings → Workflows → Import from File, then **re-enter credentials** —
all secrets were stripped from this export (see below). Specifically:

- Supabase `apikey` / `Authorization` headers → your `service_role` key
- `Send WhatsApp Reply` Authorization → Meta system-user token
- `Send Hot Lead Alert` / `Send Escalation Alert` `api-key` → Brevo key
- `Call OpenRouter API` Authorization → OpenRouter key
- Chatwoot nodes → Chatwoot `api_access_token`
- `Verify Token` code node → your `META_VERIFY_TOKEN`

## Security note

Every credential, token and key was replaced with `<REDACTED>` before
handover (52 fields), including keys embedded in code nodes. Do not
commit real values back into this file — add them inside n8n after
import.
