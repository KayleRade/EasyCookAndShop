# Kroger API — one-time setup (Kate, ~5 minutes)

The app code is wired. The Kroger **Client Secret never goes in the app,
GitHub, or chat** — you paste it once into Supabase, where only the
server-side Edge Function can read it.

Project: Easy-Cook-and-Shop (`ldlezwvkuxycgwmtikhn`)
Dashboard: https://supabase.com/dashboard/project/ldlezwvkuxycgwmtikhn

## 1. Create the token table
Dashboard → **SQL Editor** → New query → paste the contents of
`supabase/migrations/20261218_kroger_tokens.sql` → **Run**.

## 2. Deploy the Edge Function
Dashboard → **Edge Functions** → **Deploy a new function** → **Via Editor**
→ name it exactly `kroger` → paste the contents of
`supabase/functions/kroger/index.ts` → **Deploy**.
(Leave Verify JWT **on** — the app sends the user's Supabase login.)

## 3. Add the secret (you type it, nobody else sees it)
Dashboard → **Edge Functions** → **Secrets** → Add:
- `KROGER_CLIENT_SECRET` = the Client Secret you copied from Kroger on
  Dec 15 (if lost: developer.kroger.com → your app → regenerate secret,
  then paste the new one here only)
- Optional: `KROGER_CLIENT_ID` = `easycookandshop-bbck6cr1`
  (already the default in code)

Save. Secrets apply immediately, no redeploy needed.

## 4. Test
Open https://easycookandshop.com → log in → Grocery List → Kroger.
Enter a ZIP where Kroger operates (no Tampa stores), pick a store,
Connect Kroger account, then Fill my Kroger cart.

Until steps 1–3 are done, the Kroger card honestly shows
"being set up" with Kroger search links — no demo, no fake cart.
