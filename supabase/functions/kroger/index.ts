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


// ---- product preference: cheapest | store | organic | name ----
// Rank Kroger results for one ingredient. Preference filter first
// (store brand / organic / name brand), then relevance (ingredient
// words in the description), then lowest price. No match for the
// preference -> cheapest relevant match, flagged as fallback.
type Pref = "cheapest" | "store" | "organic" | "name";
// App tiers: budget -> store brand, premium -> name brand, organic.
const cleanPref = (v: unknown): Pref =>
  (v === "budget" ? "store" : v === "premium" ? "name"
   : ["cheapest", "store", "organic", "name"].includes(String(v)) ? String(v) : "store") as Pref;
const STORE_BRANDS = [
  "kroger", "private selection", "simple truth", "heritage farm", "luvsome",
  "abound", "comforts", "big k", "psst", "snowy's", "snowys", "market fresh",
  "deli fresh", "bakery fresh", "farm fresh", "home sense", "kroger brand",
];
function prodText(p: Record<string, any>) {
  return `${p.brand ?? ""} ${p.description ?? ""}`.toLowerCase();
}
function isStoreBrand(p: Record<string, any>) {
  const brand = String(p.brand ?? "").trim().toLowerCase();
  return STORE_BRANDS.some((b) => brand === b || brand.startsWith(b + " ") || prodText(p).includes(b));
}
function isOrganic(p: Record<string, any>) {
  return /\borganic\b/.test(prodText(p));
}
function prodPrice(p: Record<string, any>): number {
  const item = (p.items ?? [])[0] ?? {};
  const price = item.price ?? {};
  const v = Number(price.promo ?? price.regular ?? item.promoPrice ?? item.regularPrice);
  return Number.isFinite(v) && v > 0 ? v : Number.POSITIVE_INFINITY;
}
function relevance(p: Record<string, any>, term: string): number {
  const text = prodText(p);
  const stop = new Set(["the", "and", "with", "pack", "fresh", "frozen"]);
  const words = term.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/)
    .filter((w) => w.length > 2 && !stop.has(w));
  if (!words.length) return 0;
  return words.filter((w) => text.includes(w.replace(/s$/, ""))).length;
}
function fulfill(p: Record<string, any>) {
  const f = ((p.items ?? [])[0] ?? {}).fulfillment ?? {};
  return {curbside:f.curbside===true,delivery:f.delivery===true,instore:f.instore===true,shiptohome:f.shiptohome===true,raw:Object.keys(f)};
}
function pickupOk(p: Record<string, any>): boolean {
  const f = ((p.items ?? [])[0] ?? {}).fulfillment ?? {};
  // Cart add is PICKUP modality. Products not curbside-available at the
  // matched store are silently dropped by Kroger (204, no body), which
  // showed as "20 added" in-app but only 2 in the real cart.
  return f.curbside === true || f.pickup === true;
}
function pickProduct(products: Record<string, any>[], term: string, pref: Pref) {
  const all = products.filter((p) => p.upc || p.productId);
  const pickup = all.filter(pickupOk);
  const usable = pickup.length ? pickup : all;
  if (!usable.length) return null;
  const scored = usable.map((p, i) => ({ p, i, rel: relevance(p, term), price: prodPrice(p) }));
  const maxRel = Math.max(...scored.map((x) => x.rel));
  // Relevant tier: keep near-best word matches so "cheapest" never
  // grabs an unrelated tiny item that merely shares one word.
  const tier = scored.filter((x) => x.rel >= maxRel);
  const byPrice = (a: typeof scored[0], b: typeof scored[0]) =>
    (a.price - b.price) || (b.rel - a.rel) || (a.i - b.i);
  if (pref === "cheapest") return { chosen: [...tier].sort(byPrice)[0].p, fallback: false };
  const prefMatch = (x: typeof scored[0]) =>
    pref === "store" ? isStoreBrand(x.p)
    : pref === "organic" ? isOrganic(x.p)
    : !isStoreBrand(x.p) && String(x.p.brand ?? "").trim() !== "";
  // Best relevance first; only widen one word if the preference
  // has no match there (e.g. organic "chicken" without "breast").
  for (const floor of [maxRel, maxRel - 1]) {
    if (floor < 1) continue;
    const match = scored.filter((x) => x.rel >= floor && prefMatch(x));
    if (match.length) return { chosen: [...match].sort(byPrice)[0].p, fallback: false };
  }
  return { chosen: [...tier].sort(byPrice)[0].p, fallback: true };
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
          locationId: s.locationId, name: s.name, chain: s.chain ?? "",
          address: [s.address?.addressLine1, s.address?.city].filter(Boolean).join(", "),
        })) });
      }
      case "products": {
        if (!configured) return json({ error: "not configured" }, 503);
        const term = String(body.term ?? "");
        const pref = cleanPref(body.preference);
        const q = new URLSearchParams({ "filter.term": term, "filter.limit": "20", "filter.fulfillment": "csp" });
        if (body.locationId) q.set("filter.locationId", String(body.locationId));
        let d = await krogerGet(`/products?${q}`, await getAppToken());
        if(!(d.data??[]).length){ q.delete("filter.fulfillment"); d = await krogerGet(`/products?${q}`, await getAppToken()); }
        const pick = pickProduct(d.data ?? [], term, pref);
        console.log(JSON.stringify({event:"match",term,locationId:String(body.locationId??""),results:(d.data??[]).length,chosen:pick?.chosen?.upc??null,fulfillment:pick?fulfill(pick.chosen):null,stock:((pick?.chosen?.items??[])[0]??{}).inventory?.stockLevel??null}));
        return json({ products: d.data ?? [], preference: pref,
          chosen: pick?.chosen ?? null, fallback: pick?.fallback ?? false,
          pickup: pick ? pickupOk(pick.chosen) : false });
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
        const pref = cleanPref(body.preference);
        // Items the app already matched carry their UPC: add those
        // directly, no re-search (re-searching 20 ingredients
        // sequentially was slow enough to trip the app timeout while
        // this function later returned 200). Name-only items (older
        // clients) still get searched, in parallel.
        const cartByUpc = new Map<string, { upc: string; quantity: number; modality: string }>();
        const addedIds: string[] = [];
        const unmatched: string[] = [];
        const fallbacks: { id: string; name: string; product: string; brand: string }[] = [];
        let direct = 0, searched = 0;
        const addLine = (id: string, upc: string, quantity: number) => {
          const qty = Math.max(1, Math.min(20, Number(quantity) || 1));
          const line = cartByUpc.get(upc);
          if (line) line.quantity = Math.min(50, line.quantity + qty);
          else cartByUpc.set(upc, { upc, quantity: qty, modality: "PICKUP" });
          addedIds.push(id);
        };
        const toSearch: Record<string, any>[] = [];
        const appTok0 = await getAppToken();
        for (const it of items) {
          const upc = String(it.upc ?? it.productId ?? "").trim().padStart(13,"0");
          if (/^\d{13}$/.test(upc) && locationId) {
            // Re-verify direct UPC at this store: cached matches may be
            // non-curbside and Kroger silently drops them (204).
            try {
              const q=new URLSearchParams({"filter.locationId":locationId});
              const d=await krogerGet(`/products/${upc}?${q}`,appTok0);
              const prod=(d.data??[])[0];
              console.log(JSON.stringify({event:"verify-upc",id:String(it.id),upc,found:Boolean(prod),fulfillment:prod?fulfill(prod):null,stock:((prod?.items??[])[0]??{}).inventory?.stockLevel??null}));
              if(prod && pickupOk(prod)){ direct++; addLine(String(it.id),upc,it.quantity); continue; }
            } catch(e){ console.log(JSON.stringify({event:"verify-upc-error",upc,error:String(e)})); }
            toSearch.push(it); // re-match with csp filter
          } else if (/^[A-Za-z0-9-]{6,20}$/.test(upc)) {
            direct++; addLine(String(it.id), upc, it.quantity);
          } else toSearch.push(it);
        }
        if (toSearch.length) {
          const appTok = await getAppToken();
          await Promise.all(toSearch.map(async (it) => {
            searched++;
            try {
              const term = pref === "organic" && !/organic/i.test(String(it.name))
                ? `organic ${it.name}` : String(it.name);
              const q = new URLSearchParams({ "filter.term": term, "filter.limit": "20", "filter.fulfillment": "csp" });
              if (locationId) q.set("filter.locationId", locationId);
              let d = await krogerGet(`/products?${q}`, appTok);
              if(!(d.data??[]).length){ q.delete("filter.fulfillment"); d=await krogerGet(`/products?${q}`,appTok); }
              console.log(JSON.stringify({event:"rematch",id:String(it.id),term,results:(d.data??[]).length}));
              const pick = pickProduct(d.data ?? [], String(it.name), pref);
              if (!pick) { unmatched.push(String(it.id)); return; }
              if (pick.fallback) fallbacks.push({ id: String(it.id), name: String(it.name),
                product: String(pick.chosen.description ?? ""), brand: String(pick.chosen.brand ?? "") });
              addLine(String(it.id), String(pick.chosen.upc ?? pick.chosen.productId), it.quantity);
            } catch { unmatched.push(String(it.id)); }
          }));
        }
        const cartItems = [...cartByUpc.values()];
        console.log(JSON.stringify({ event: "fill-cart", requested: items.length,
          direct, searched, cartLines: cartItems.length, unmatched: unmatched.length,
          locationId, modality: "PICKUP",
          upcs: cartItems.map((c) => `${c.upc}x${c.quantity}`) }));
        let cartStatus: number | null = null;
        const perItem: {upc:string;status:number}[] = [];
        for (const line of cartItems) {
          const res = await fetch(`${KROGER}/cart/add`, {
            method: "PUT",
            headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" },
            body: JSON.stringify({ items: [line] }),
          });
          cartStatus = res.status;
          perItem.push({upc:line.upc,status:res.status});
          console.log(JSON.stringify({event:"cart-add-one",upc:line.upc,qty:line.quantity,modality:line.modality,status:res.status}));
          if(!res.ok) console.log(JSON.stringify({event:"cart-add-one-error",upc:line.upc,detail:(await res.text().catch(()=>"")).slice(0,300)}));
        }
        console.log(JSON.stringify({event:"fill-cart-result",cartStatus,added:addedIds.length,unmatched:unmatched.length,perItem}));
        return json({ added: addedIds.length, addedIds, cartLines: cartItems.length,
          cartStatus, direct, searched, unmatched, fallbacks, perItem, preference: pref });
      }
      default:
        return json({ error: "unknown action" }, 400);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : "error";
    return json({ error: msg }, msg === "unauthorized" ? 401 : 500);
  }
});
