-- ============================================================================
-- Smart College Treasure Hunt — multi-device cloud sync
-- Migration: 20261222000001_multi_device_cloud_sync.sql
--
-- Apply to a NEW / PREVIEW Supabase project first. Do NOT run against the live
-- production database until the production migration checklist is approved.
-- ============================================================================

begin;

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- profiles
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text not null default '',
  full_name text not null default 'Explorer',
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- treasures
create table if not exists public.treasures (
  id text primary key,
  name text not null check (char_length(name) between 1 and 120),
  location text not null check (char_length(location) between 1 and 120),
  message text not null check (char_length(message) between 1 and 500),
  points integer not null default 100 check (points between 10 and 5000),
  active boolean not null default true,
  marker_data_url text not null check (char_length(marker_data_url) <= 1600000),
  treasure_image_url text not null check (char_length(treasure_image_url) <= 1600000),
  color text,
  accent text,
  symbol text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create index if not exists treasures_active_idx
  on public.treasures (active) where deleted_at is null;

-- ---------------------------------------------------------------- discoveries
-- One row per (student, treasure). The UNIQUE constraint is the database-level
-- guarantee that a treasure can never be claimed twice by the same account,
-- even when two devices submit the claim at the exact same instant.
create table if not exists public.discoveries (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles (id) on delete cascade,
  treasure_id text not null references public.treasures (id) on delete restrict,
  points integer not null check (points > 0),
  discovered_at timestamptz not null default now(),
  constraint discoveries_user_treasure_key unique (user_id, treasure_id)
);

create index if not exists discoveries_user_id_idx on public.discoveries (user_id);
create index if not exists discoveries_treasure_id_idx on public.discoveries (treasure_id);
create index if not exists discoveries_discovered_at_idx on public.discoveries (discovered_at desc);

-- ---------------------------------------------------------------- game settings
create table if not exists public.game_settings (
  id boolean primary key default true check (id = true),
  event_title text not null default 'Annual Campus Treasure Hunt 2026',
  event_started_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

insert into public.game_settings (id, event_title)
values (true, 'Annual Campus Treasure Hunt 2026')
on conflict (id) do nothing;

-- ---------------------------------------------------------------- new-user trigger
-- Creates a profile row automatically for every Supabase Auth sign-up.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.profiles (id, email, full_name)
  values (
    new.id,
    coalesce(new.email, ''),
    coalesce(
      nullif(btrim(coalesce(new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'name', '')), ''),
      nullif(split_part(coalesce(new.email, ''), '@', 1), ''),
      'Explorer'
    )
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------- atomic claim function
-- Called only from the trusted Vercel Serverless Function using the verified
-- Supabase Auth user id. Points are read from public.treasures (never trusted
-- from the client). Duplicate claims are rejected atomically by the unique
-- constraint via INSERT ... ON CONFLICT DO NOTHING RETURNING.
create or replace function public.claim_treasure(p_user_id uuid, p_treasure_id text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_treasure public.treasures%rowtype;
  v_discovery public.discoveries%rowtype;
begin
  if p_user_id is null or p_treasure_id is null or btrim(p_treasure_id) = '' then
    return jsonb_build_object('ok', false, 'code', 'invalid_request');
  end if;

  if not exists (select 1 from public.profiles where id = p_user_id) then
    return jsonb_build_object('ok', false, 'code', 'profile_not_found');
  end if;

  select *
    into v_treasure
    from public.treasures t
   where t.id = p_treasure_id
     and t.active = true
     and t.deleted_at is null;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'treasure_not_found');
  end if;

  insert into public.discoveries (user_id, treasure_id, points)
  values (p_user_id, v_treasure.id, v_treasure.points)
  on conflict (user_id, treasure_id) do nothing
  returning * into v_discovery;

  if not found then
    return jsonb_build_object(
      'ok', false,
      'code', 'already_claimed',
      'treasure', to_jsonb(v_treasure)
    );
  end if;

  return jsonb_build_object(
    'ok', true,
    'code', 'claimed',
    'treasure', to_jsonb(v_treasure),
    'record', to_jsonb(v_discovery)
  );
end;
$$;

-- ---------------------------------------------------------------- privileges & RLS
-- All table access goes through the Vercel Serverless Functions (trusted Postgres
-- connection). Browser/anon/authenticated Supabase clients get no direct table
-- or function access.
alter table public.profiles enable row level security;
alter table public.treasures enable row level security;
alter table public.discoveries enable row level security;
alter table public.game_settings enable row level security;

revoke all on function public.claim_treasure(uuid, text) from public;
revoke all on function public.handle_new_user() from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on table public.profiles, public.treasures, public.discoveries, public.game_settings from anon';
    execute 'revoke all on function public.claim_treasure(uuid, text) from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on table public.profiles, public.treasures, public.discoveries, public.game_settings from authenticated';
    execute 'revoke all on function public.claim_treasure(uuid, text) from authenticated';
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.claim_treasure(uuid, text) to service_role';
    execute 'grant select, insert, update, delete on table public.profiles, public.treasures, public.discoveries, public.game_settings to service_role';
    execute 'grant usage, select on all sequences in schema public to service_role';
  end if;
end;
$$;

commit;
