-- Kroger OAuth tokens: server-side only.
-- RLS is enabled with NO policies, so browser/anon/authenticated clients
-- can never read or write this table. Only the service role (used inside
-- the kroger Edge Function) bypasses RLS.
create table if not exists public.kroger_tokens (
  user_id uuid primary key references auth.users (id) on delete cascade,
  access_token text,
  refresh_token text,
  expires_at timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.kroger_tokens enable row level security;
revoke all on public.kroger_tokens from anon, authenticated;
