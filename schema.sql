-- Wipes the public schema, then creates the intercom tables.
drop schema public cascade;
create schema public;
grant usage on schema public to postgres, anon, authenticated, service_role;
grant all on schema public to postgres, service_role;
alter default privileges in schema public grant all on tables to postgres, anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to postgres, anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to postgres, anon, authenticated, service_role;

create table public.devices (
  id text primary key,
  name text not null,
  location text,
  has_mic boolean not null default false,
  has_camera boolean not null default false,
  has_speaker boolean not null default true,
  online boolean not null default false,
  last_seen timestamptz not null default now()
);
create table public.messages (
  id bigint generated always as identity primary key,
  room text,
  sender_id text,
  sender_name text,
  body text not null check (char_length(body) <= 1000),
  created_at timestamptz not null default now()
);
create index messages_created_at_idx on public.messages (created_at desc);

-- Personal home app, no user login: open to every client role (anon and authenticated).
alter table public.devices enable row level security;
alter table public.messages enable row level security;
create policy "devices open read" on public.devices for select to anon, authenticated using (true);
create policy "devices open insert" on public.devices for insert to anon, authenticated with check (true);
create policy "devices open update" on public.devices for update to anon, authenticated using (true) with check (true);
create policy "messages open read" on public.messages for select to anon, authenticated using (true);
create policy "messages open insert" on public.messages for insert to anon, authenticated with check (true);

-- Short one-time pairing codes so phone QR codes stay small and scannable.
-- The table cannot be read directly; only these two functions can touch it.
create table public.pairings (
  code text primary key,
  payload jsonb not null,
  expires_at timestamptz not null default now() + interval '15 minutes'
);
alter table public.pairings enable row level security;
revoke all on public.pairings from anon, authenticated;

create function public.create_pairing(p_code text, p_payload jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_code !~ '^[a-z0-9]{10,32}$' then raise exception 'bad code'; end if;
  if pg_column_size(p_payload) > 4000 then raise exception 'payload too large'; end if;
  delete from public.pairings where expires_at < now();
  insert into public.pairings(code, payload) values (p_code, p_payload);
end $$;

create function public.claim_pairing(p_code text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r jsonb;
begin
  delete from public.pairings where code = p_code and expires_at > now() returning payload into r;
  return r;
end $$;

revoke all on function public.create_pairing(text, jsonb) from public;
revoke all on function public.claim_pairing(text) from public;
grant execute on function public.create_pairing(text, jsonb) to anon;
grant execute on function public.claim_pairing(text) to anon;
