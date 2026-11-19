/**
 * Base URL for Meta Graph API calls. Defaults to the real Graph API;
 * META_GRAPH_BASE overrides it so test servers can point WhatsApp sends at a
 * local stub. Never set META_GRAPH_BASE in production.
 */
export const META_GRAPH_BASE = (
  process.env.META_GRAPH_BASE ?? "https://graph.facebook.com"
).replace(/\/+$/, "");
