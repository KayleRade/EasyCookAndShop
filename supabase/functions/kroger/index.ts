// Easy Cook and Shop — Kroger API proxy (Supabase Edge Function)
// The Kroger Client Secret lives ONLY in Supabase Edge Function secrets
// (KROGER_CLIENT_SECRET). It is never sent to the browser, GitHub, or chat.
// Actions: status | locations | products | auth-url | exchange | fill-cart
import { createClient } from "jsr:@supabase/supabase-js@2";

const CLIENT_ID = Deno.env.get("KROGER_CLIENT_ID") ?? "easycookandshop-bbck6cr1";
const CLIENT_SECRET = Deno.env.get("KROGER_CLIENT_SECRET") ?? "";
const REDIRECT_URI = "https://easycookandshop.com/auth/kroger/callback";
const KROGER = "https://api.kroger.com/v1";
const cors = {
  "Access-Control-Allow-Origin": "https://easycookandshop.com",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

async function requireUser(req: Request) {
  const auth = req.headers.get("Authorization") ?? "";
  const { data, error } = await admin.auth.getUser(auth.replace(/^Bearer\s+/i, ""));
  if (error || !data.user) throw new Error("unauthorized");
  return data.user;
}

async function tokenRequest(params: Record<string, string>) {
  const res = await fetch(`${KROGER}/connect/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: "Basic " + btoa(`${CLIENT_ID}:${CLIENT_SECRET}`),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(params),
  });
  if (!res.ok) throw new Error(`kroger token ${res.status}`);
  return await res.json();
}

// Client-credentials token (products/locations), cached in memory.
let appToken = "", appTokenExp = 0;
async function getAppToken() {
  if (appToken && Date.now() < appTokenExp - 60_000) return appToken;
  const t = await tokenRequest({ grant_type: "client_credentials", scope: "product.compact" });
  appToken = t.access_token;
  appTokenExp = Date.now() + (t.expires_in ?? 1800) * 1000;
  return appToken;
}

async function krogerGet(path: string, token: string) {
  const res = await fetch(`${KROGER}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`kroger ${res.status}`);
  return await res.json();
}

// User token for cart: stored server-side only (kroger_tokens, service-role
// access only), refreshed with the refresh_token grant when expired.
async function getUserToken(userId: string): Promise<string | null> {
  const { data } = await admin.from("kroger_tokens").select("*").eq("user_id", userId).maybeSingle();
  if (!data) return null;
  if (data.access_token && new Date(data.expires_at).getTime() > Date.now() + 60_000) return data.access_token;
  if (!data.refresh_token) return null;
  try {
    const t = await tokenRequest({ grant_type: "refresh_token", refresh_token: data.refresh_token });
    await saveTokens(userId, t);
    return t.access_token;
  } catch { return null; }
}
async function saveTokens(userId: string, t: Record<string, unknown>) {
  await admin.from("kroger_tokens").upsert({
    user_id: userId,
    access_token: t.access_token,
    refresh_token: t.refresh_token ?? null,
    expires_at: new Date(Date.now() + Number(t.expires_in ?? 1800) * 1000).toISOString(),
    updated_at: new Date().toISOString(),
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  try {
    const user = await requireUser(req);
    const body = await req.json().catch(() => ({}));
    const configured = Boolean(CLIENT_SECRET);

    switch (body.action) {
      case "status": {
        const connected = configured ? Boolean(await getUserToken(user.id)) : false;
        return json({ configured, connected });
      }
      case "locations": {
        if (!configured) return json({ error: "not configured" }, 503);
        const zip = String(body.zip ?? "").replace(/\D/g, "").slice(0, 5);
        if (zip.length !== 5) return json({ error: "zip" }, 400);
        const d = await krogerGet(`/locations?filter.zipCode.near=${zip}&filter.limit=5`, await getAppToken());
        return json({ stores: (d.data ?? []).map((s: Record<string, any>) => ({
          locationId: s.locationId, name: s.name,
          address: [s.address?.addressLine1, s.address?.city].filter(Boolean).join(", "),
        })) });
      }
      case "products": {
        if (!configured) return json({ error: "not configured" }, 503);
        const q = new URLSearchParams({ "filter.term": String(body.term ?? ""), "filter.limit": "5" });
        if (body.locationId) q.set("filter.locationId", String(body.locationId));
        const d = await krogerGet(`/products?${q}`, await getAppToken());
        return json({ products: d.data ?? [] });
      }
      case "auth-url": {
        if (!configured) return json({ error: "not configured" }, 503);
        const state = crypto.randomUUID();
        const q = new URLSearchParams({
          scope: "cart.basic:write profile.compact", response_type: "code",
          client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, state,
        });
        return json({ url: `${KROGER}/connect/oauth2/authorize?${q}`, state });
      }
      case "exchange": {
        if (!configured) return json({ error: "not configured" }, 503);
        const t = await tokenRequest({
          grant_type: "authorization_code", code: String(body.code ?? ""), redirect_uri: REDIRECT_URI,
        });
        await saveTokens(user.id, t);
        return json({ connected: true });
      }
      case "fill-cart": {
        if (!configured) return json({ error: "not configured" }, 503);
        const userToken = await getUserToken(user.id);
        if (!userToken) return json({ error: "connect Kroger first" }, 401);
        const locationId = String(body.locationId ?? "");
        const items = Array.isArray(body.items) ? body.items.slice(0, 60) : [];
        const appTok = await getAppToken();
        const cartItems: { upc: string; quantity: number; modality: string }[] = [];
        const unmatched: string[] = [];
        for (const it of items) {
          try {
            const q = new URLSearchParams({ "filter.term": String(it.name), "filter.limit": "5" });
            if (locationId) q.set("filter.locationId", locationId);
            const d = await krogerGet(`/products?${q}`, appTok);
            const first = (d.data ?? []).find((p: Record<string, any>) => p.upc || p.productId);
            if (!first) { unmatched.push(String(it.id)); continue; }
            cartItems.push({
              upc: String(first.upc ?? first.productId),
              quantity: Math.max(1, Math.min(20, Number(it.quantity) || 1)),
              modality: "PICKUP",
            });
          } catch { unmatched.push(String(it.id)); }
        }
        if (cartItems.length) {
          const res = await fetch(`${KROGER}/cart/add`, {
            method: "PUT",
            headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" },
            body: JSON.stringify({ items: cartItems }),
          });
          if (!res.ok) return json({ error: `kroger cart ${res.status}` }, 502);
        }
        return json({ added: cartItems.length, unmatched });
      }
      default:
        return json({ error: "unknown action" }, 400);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : "error";
    return json({ error: msg }, msg === "unauthorized" ? 401 : 500);
  }
});
