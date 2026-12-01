-- w00filmes — 005: fecha profile_card para chamadas anônimas.
-- Rode uma vez no Supabase → SQL Editor → New query → Run.
-- Seguro reexecutar.

revoke all on function public.profile_card(uuid) from public;
revoke all on function public.profile_card(uuid) from anon;
grant execute on function public.profile_card(uuid) to authenticated;
