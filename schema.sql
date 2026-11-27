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

-- Personal home app, no user login: open access with the publishable key.
alter table public.devices enable row level security;
alter table public.messages enable row level security;
create policy "devices open read" on public.devices for select to anon using (true);
create policy "devices open insert" on public.devices for insert to anon with check (true);
create policy "devices open update" on public.devices for update to anon using (true) with check (true);
create policy "messages open read" on public.messages for select to anon using (true);
create policy "messages open insert" on public.messages for insert to anon with check (true);
