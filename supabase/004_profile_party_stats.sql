-- w00filmes — 004: estatísticas públicas de perfil + travas de sala
-- Rode uma vez no Supabase → SQL Editor → New query → Run.
-- Seguro reexecutar: usa IF NOT EXISTS / CREATE OR REPLACE.

-- ---------------------------------------------------------------------------
-- Estatísticas públicas (tempo assistido e contagens)
-- ---------------------------------------------------------------------------
alter table public.profiles add column if not exists watch_seconds bigint not null default 0;
alter table public.profiles add column if not exists movies_watched integer not null default 0;
alter table public.profiles add column if not exists series_watched integer not null default 0;
alter table public.profiles add column if not exists animes_watched integer not null default 0;
alter table public.profiles add column if not exists stats_updated_at timestamptz;

-- A view pública existente não expõe as colunas novas. Recriar com as
-- estatísticas no fim mantém compatibilidade com quem já lê a view.
create or replace view public.profile_directory
with (security_invoker = true)
as
select
  id,
  name,
  color,
  plan,
  bio,
  favorite_genre,
  joined,
  avatar_url,
  watch_seconds,
  movies_watched,
  series_watched,
  animes_watched,
  stats_updated_at
from public.profiles;

-- Cartão público de perfil: dados básicos + estatísticas + relação de amizade.
create or replace function public.profile_card(p_user uuid)
returns table (
  id uuid,
  name text,
  avatar_url text,
  bio text,
  favorite_genre text,
  joined date,
  watch_seconds bigint,
  movies_watched integer,
  series_watched integer,
  animes_watched integer,
  relation text,
  friendship_id uuid
)
language sql
stable
security definer
set search_path = public
as $$
  select
    p.id,
    p.name,
    p.avatar_url,
    p.bio,
    p.favorite_genre,
    p.joined,
    p.watch_seconds,
    p.movies_watched,
    p.series_watched,
    p.animes_watched,
    case
      when p.id = auth.uid() then 'self'
      when f.status = 'accepted' then 'friend'
      when f.status = 'pending' and f.requester = auth.uid() then 'sent'
      when f.status = 'pending' and f.addressee = auth.uid() then 'received'
      else 'none'
    end as relation,
    f.id as friendship_id
  from public.profiles p
  left join public.friendships f
    on (f.requester = p.id and f.addressee = auth.uid())
    or (f.addressee = p.id and f.requester = auth.uid())
  where p.id = p_user
  limit 1;
$$;

revoke all on function public.profile_card(uuid) from public;
revoke all on function public.profile_card(uuid) from anon;
grant execute on function public.profile_card(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Expulsar / silenciar sem sair do Realtime
-- O host grava as listas em rooms.playback_state (banned / muted). Os gatilhos
-- abaixo impedem reentrada e mensagem mesmo se o cliente tentar burlar a UI.
-- ---------------------------------------------------------------------------
drop policy if exists "room_members_delete_host" on public.room_members;
create policy "room_members_delete_host"
  on public.room_members for delete
  using (
    exists (
      select 1 from public.rooms r
      where r.id = room_members.room_id and r.host = auth.uid()
    )
  );

create or replace function public.w00_block_banned_room_member()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_banned jsonb;
begin
  select coalesce(r.playback_state -> 'banned', '[]'::jsonb)
    into v_banned
  from public.rooms r
  where r.id = new.room_id;

  if v_banned @> jsonb_build_array(jsonb_build_object('id', new.user_id::text)) then
    raise exception 'banned from room';
  end if;
  return new;
end;
$$;

drop trigger if exists w00_block_banned_room_member on public.room_members;
create trigger w00_block_banned_room_member
  before insert on public.room_members
  for each row execute function public.w00_block_banned_room_member();

create or replace function public.w00_block_muted_room_message()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_muted jsonb;
begin
  select coalesce(r.playback_state -> 'muted', '[]'::jsonb)
    into v_muted
  from public.rooms r
  where r.id = new.room_id;

  if v_muted @> jsonb_build_array(jsonb_build_object('id', new.user_id::text)) then
    raise exception 'muted in room';
  end if;
  return new;
end;
$$;

drop trigger if exists w00_block_muted_room_message on public.room_messages;
create trigger w00_block_muted_room_message
  before insert on public.room_messages
  for each row execute function public.w00_block_muted_room_message();
