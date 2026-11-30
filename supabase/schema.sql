-- Informa database: companies (organizations), users, customers, reminders.
-- Every table is protected by row-level security: people only ever see companies they belong to.
-- Safe to run more than once.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- tables
create table if not exists public.profiles (
  id         uuid primary key references auth.users(id) on delete cascade,
  email      text not null,
  full_name  text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists profiles_email_idx on public.profiles (lower(email));

-- Emails listed here become platform admins the next time they sign in.
create table if not exists public.platform_admin_emails (email text primary key check (email = lower(email)));
create table if not exists public.platform_admins (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.organizations (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(trim(name)) > 0),
  brand_color text not null default '#1d6b3f' check (brand_color ~ '^#[0-9a-fA-F]{6}$'),
  logo        text check (logo is null or length(logo) < 400000),   -- small image as a data: URL
  phone       text not null default '',
  email       text not null default '',
  website     text not null default '',
  review_link text not null default '',
  settings    jsonb not null default '{}'::jsonb,
  onboarded   boolean not null default false,
  created_by  uuid references auth.users(id) on delete set null,
  created_at  timestamptz not null default now()
);

-- Private link for subscribing phone calendars to a company's calendar (anyone with the link can read it).
alter table public.organizations add column if not exists calendar_token text default encode(gen_random_bytes(18), 'hex');
update public.organizations set calendar_token = encode(gen_random_bytes(18), 'hex') where calendar_token is null;
create unique index if not exists organizations_calendar_token_idx on public.organizations (calendar_token);

create table if not exists public.memberships (
  org_id     uuid not null references public.organizations(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  role       text not null default 'tech',
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);
-- Roles: admin = everything; tech = edit customers, not company settings; viewer = read only.
alter table public.memberships drop constraint if exists memberships_role_check;
alter table public.memberships add constraint memberships_role_check check (role in ('admin', 'tech', 'viewer'));
create index if not exists memberships_user_idx on public.memberships (user_id);

create table if not exists public.invites (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organizations(id) on delete cascade,
  email       text not null check (email = lower(email)),
  role        text not null default 'tech',
  token       text not null unique default encode(gen_random_bytes(18), 'hex'),
  invited_by  uuid references auth.users(id) on delete set null,
  created_at  timestamptz not null default now(),
  accepted_at timestamptz,
  unique (org_id, email)
);
alter table public.invites drop constraint if exists invites_role_check;
alter table public.invites add constraint invites_role_check check (role in ('admin', 'tech', 'viewer'));

create table if not exists public.customers (
  org_id      uuid not null references public.organizations(id) on delete cascade,
  id          text not null check (id ~ '^[A-Za-z0-9_-]{3,40}$'),
  data        jsonb not null,
  unsub_token text not null unique default encode(gen_random_bytes(18), 'hex'),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  primary key (org_id, id)
);

-- Write-only from the app: keys for the company's texting phone. Only the reminder service reads them.
create table if not exists public.org_integrations (
  org_id            uuid primary key references public.organizations(id) on delete cascade,
  textbee_api_key   text,
  textbee_device_id text,
  updated_at        timestamptz not null default now()
);
alter table public.org_integrations add column if not exists gmail_address text;
alter table public.org_integrations add column if not exists gmail_app_password text;

create table if not exists public.push_subs (
  endpoint   text not null,
  org_id     uuid not null references public.organizations(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  p256dh     text not null,
  auth       text not null,
  created_at timestamptz not null default now(),
  primary key (endpoint, org_id)
);

create table if not exists public.notify_log (
  id          bigint generated always as identity primary key,
  org_id      uuid references public.organizations(id) on delete cascade,
  dedupe      text unique,
  customer_id text,
  kind        text not null,
  channel     text not null,
  status      text not null,
  detail      text not null default '',
  created_at  timestamptz not null default now()
);
create index if not exists notify_log_org_idx on public.notify_log (org_id, created_at desc);

-- ---------------------------------------------------------------- helpers
create or replace function public.is_platform_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from platform_admins where user_id = auth.uid());
$$;

create or replace function public.org_role(o uuid) returns text
language sql stable security definer set search_path = public as $$
  select role from memberships where org_id = o and user_id = auth.uid();
$$;

create or replace function public.is_member(o uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.org_role(o) is not null or public.is_platform_admin();
$$;

create or replace function public.is_org_admin(o uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(public.org_role(o) = 'admin', false) or public.is_platform_admin();
$$;

create or replace function public.can_edit(o uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(public.org_role(o) in ('admin', 'tech'), false) or public.is_platform_admin();
$$;

-- New sign-ups get a profile row (email + name) so teammates and admins can see who they are.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into profiles (id, email, full_name)
  values (new.id, lower(new.email), coalesce(new.raw_user_meta_data ->> 'full_name', ''))
  on conflict (id) do update set email = excluded.email;
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------- row-level security
alter table public.profiles              enable row level security;
alter table public.platform_admin_emails enable row level security;
alter table public.platform_admins       enable row level security;
alter table public.organizations         enable row level security;
alter table public.memberships           enable row level security;
alter table public.invites               enable row level security;
alter table public.customers             enable row level security;
alter table public.org_integrations      enable row level security;
alter table public.push_subs             enable row level security;
alter table public.notify_log            enable row level security;

drop policy if exists profiles_read on public.profiles;
create policy profiles_read on public.profiles for select to authenticated using (
  id = auth.uid() or public.is_platform_admin() or exists (
    select 1 from public.memberships a join public.memberships b on a.org_id = b.org_id
    where a.user_id = auth.uid() and b.user_id = profiles.id));
drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

drop policy if exists admin_emails_all on public.platform_admin_emails;
create policy admin_emails_all on public.platform_admin_emails for all to authenticated using (public.is_platform_admin()) with check (public.is_platform_admin());
drop policy if exists admins_read on public.platform_admins;
create policy admins_read on public.platform_admins for select to authenticated using (user_id = auth.uid() or public.is_platform_admin());

drop policy if exists orgs_read on public.organizations;
create policy orgs_read on public.organizations for select to authenticated using (public.is_member(id));
drop policy if exists orgs_update on public.organizations;
create policy orgs_update on public.organizations for update to authenticated using (public.is_org_admin(id)) with check (public.is_org_admin(id));
drop policy if exists orgs_delete on public.organizations;
create policy orgs_delete on public.organizations for delete to authenticated using (public.is_platform_admin());

drop policy if exists members_read on public.memberships;
create policy members_read on public.memberships for select to authenticated using (user_id = auth.uid() or public.is_member(org_id));
drop policy if exists members_update on public.memberships;
create policy members_update on public.memberships for update to authenticated using (public.is_org_admin(org_id)) with check (public.is_org_admin(org_id));
drop policy if exists members_delete on public.memberships;
create policy members_delete on public.memberships for delete to authenticated using (public.is_org_admin(org_id) or user_id = auth.uid());

drop policy if exists invites_all on public.invites;
create policy invites_all on public.invites for all to authenticated using (public.is_org_admin(org_id)) with check (public.is_org_admin(org_id));

drop policy if exists customers_all on public.customers;
drop policy if exists customers_read on public.customers;
create policy customers_read on public.customers for select to authenticated using (public.is_member(org_id));
drop policy if exists customers_insert on public.customers;
create policy customers_insert on public.customers for insert to authenticated with check (public.can_edit(org_id));
drop policy if exists customers_update on public.customers;
create policy customers_update on public.customers for update to authenticated using (public.can_edit(org_id)) with check (public.can_edit(org_id));
drop policy if exists customers_delete on public.customers;
create policy customers_delete on public.customers for delete to authenticated using (public.can_edit(org_id));

drop policy if exists integrations_insert on public.org_integrations;
create policy integrations_insert on public.org_integrations for insert to authenticated with check (public.is_org_admin(org_id));
drop policy if exists integrations_update on public.org_integrations;
create policy integrations_update on public.org_integrations for update to authenticated using (public.is_org_admin(org_id)) with check (public.is_org_admin(org_id));

drop policy if exists push_own on public.push_subs;
create policy push_own on public.push_subs for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid() and public.is_member(org_id));

drop policy if exists log_read on public.notify_log;
create policy log_read on public.notify_log for select to authenticated using (public.is_member(org_id));

-- ---------------------------------------------------------------- actions the app calls
-- Called after every sign-in: joins any companies this email was invited to, and grants platform admin if listed.
create or replace function public.claim_invites() returns integer
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); my_email text := lower(coalesce(auth.jwt() ->> 'email', '')); n integer := 0;
begin
  if me is null or my_email = '' then return 0; end if;
  insert into profiles (id, email) values (me, my_email) on conflict (id) do update set email = excluded.email;
  if exists (select 1 from platform_admin_emails where email = my_email) then
    insert into platform_admins (user_id) values (me) on conflict do nothing;
  end if;
  with pending as (
    update invites set accepted_at = now() where email = my_email and accepted_at is null returning org_id, role
  ), added as (
    insert into memberships (org_id, user_id, role) select org_id, me, role from pending
    on conflict (org_id, user_id) do nothing returning 1
  ) select count(*) into n from added;
  return n;
end $$;

-- Joining with an invite link (works even if they signed up with a different email).
create or replace function public.accept_invite(p_token text) returns uuid
language plpgsql security definer set search_path = public as $$
declare inv invites;
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  select * into inv from invites where token = p_token and accepted_at is null;
  if inv.id is null then raise exception 'This invite link has already been used or was cancelled'; end if;
  insert into memberships (org_id, user_id, role) values (inv.org_id, auth.uid(), inv.role) on conflict (org_id, user_id) do nothing;
  update invites set accepted_at = now() where id = inv.id;
  return inv.org_id;
end $$;

-- Platform-wide switches (e.g. whether people can start their own company without an invite).
create table if not exists public.platform_settings (key text primary key, value jsonb not null);
alter table public.platform_settings enable row level security;
drop policy if exists platform_settings_read on public.platform_settings;
create policy platform_settings_read on public.platform_settings for select to authenticated using (true);
drop policy if exists platform_settings_write on public.platform_settings;
create policy platform_settings_write on public.platform_settings for all to authenticated using (public.is_platform_admin()) with check (public.is_platform_admin());
insert into public.platform_settings (key, value) values ('self_signup', 'false'::jsonb) on conflict (key) do nothing;

create or replace function public.create_organization(p_name text) returns uuid
language plpgsql security definer set search_path = public as $$
declare oid uuid;
begin
  if auth.uid() is null then raise exception 'Sign in first'; end if;
  if not public.is_platform_admin() and not coalesce((select (value)::text = 'true' from platform_settings where key = 'self_signup'), false) then
    raise exception 'New companies are set up by invitation. Ask your administrator to add you.';
  end if;
  insert into organizations (name, created_by) values (trim(p_name), auth.uid()) returning id into oid;
  insert into memberships (org_id, user_id, role) values (oid, auth.uid(), 'admin');
  return oid;
end $$;

-- Adds someone to a company: links them right away if they have an account, otherwise saves an invite
-- that is claimed when they sign up. Company admins and platform admins can use it.
create or replace function public.add_member(p_org uuid, p_email text, p_role text default 'tech') returns jsonb
language plpgsql security definer set search_path = public as $$
declare uid uuid; e text := lower(trim(p_email)); tok text;
begin
  if not public.is_org_admin(p_org) then raise exception 'Only company admins can add people'; end if;
  if p_role not in ('admin', 'tech', 'viewer') then raise exception 'Unknown role'; end if;
  if e !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'That email address does not look right'; end if;
  select id into uid from profiles where email = e;
  if uid is not null then
    insert into memberships (org_id, user_id, role) values (p_org, uid, p_role)
    on conflict (org_id, user_id) do update set role = excluded.role;
    return jsonb_build_object('status', 'linked', 'user_id', uid);
  end if;
  insert into invites (org_id, email, role, invited_by) values (p_org, e, p_role, auth.uid())
  on conflict (org_id, email) do update set role = excluded.role, accepted_at = null
  returning token into tok;
  return jsonb_build_object('status', 'invited', 'token', tok);
end $$;

-- Platform admin: create a company and link its first admin in one step.
create or replace function public.admin_create_org(p_name text, p_owner_email text default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare oid uuid;
begin
  if not public.is_platform_admin() then raise exception 'Platform admins only'; end if;
  insert into organizations (name, created_by) values (trim(p_name), auth.uid()) returning id into oid;
  if coalesce(trim(p_owner_email), '') <> '' then perform public.add_member(oid, p_owner_email, 'admin'); end if;
  return oid;
end $$;



-- Team list for a company (members plus pending invites).
create or replace function public.org_team(p_org uuid) returns table (user_id uuid, email text, full_name text, role text, pending boolean, token text)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_member(p_org) then raise exception 'Not a member of this company'; end if;
  return query
    select m.user_id, p.email, p.full_name, m.role, false, null::text
      from memberships m join profiles p on p.id = m.user_id where m.org_id = p_org
    union all
    select null, i.email, '', i.role, true, case when public.is_org_admin(p_org) then i.token end
      from invites i where i.org_id = p_org and i.accepted_at is null
    order by 5, 2;
end $$;

create or replace function public.org_sms_configured(p_org uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_member(p_org) and exists (select 1 from org_integrations where org_id = p_org and coalesce(textbee_api_key, '') <> '');
$$;

-- Company admins save texting / Gmail settings through these (keys stay write-only: nobody reads them back).
create or replace function public.set_sms_integration(p_org uuid, p_key text, p_device text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_org_admin(p_org) then raise exception 'Only company admins can change this'; end if;
  insert into org_integrations (org_id, textbee_api_key, textbee_device_id, updated_at)
  values (p_org, nullif(trim(p_key), ''), nullif(trim(p_device), ''), now())
  on conflict (org_id) do update set textbee_api_key = excluded.textbee_api_key, textbee_device_id = excluded.textbee_device_id, updated_at = now();
end $$;

create or replace function public.set_gmail_integration(p_org uuid, p_address text, p_password text) returns void
language plpgsql security definer set search_path = public as $$
declare a text := lower(trim(coalesce(p_address, ''))); pw text := regexp_replace(coalesce(p_password, ''), '\s', '', 'g');
begin
  if not public.is_org_admin(p_org) then raise exception 'Only company admins can change this'; end if;
  if a <> '' and a !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'That email address does not look right'; end if;
  insert into org_integrations (org_id, gmail_address, gmail_app_password, updated_at)
  values (p_org, nullif(a, ''), nullif(pw, ''), now())
  on conflict (org_id) do update set gmail_address = excluded.gmail_address,
    gmail_app_password = coalesce(excluded.gmail_app_password, case when excluded.gmail_address is null then null else org_integrations.gmail_app_password end),
    updated_at = now();
end $$;

-- New calendar link (the old one stops working), e.g. if it was shared by mistake.
create or replace function public.rotate_calendar_token(p_org uuid) returns text
language plpgsql security definer set search_path = public as $$
declare t text := encode(gen_random_bytes(18), 'hex');
begin
  if not public.is_org_admin(p_org) then raise exception 'Only company admins can change this'; end if;
  update organizations set calendar_token = t where id = p_org;
  return t;
end $$;

-- What's connected, without revealing any keys.
create or replace function public.org_integration_status(p_org uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select case when public.is_member(p_org) then jsonb_build_object(
    'sms', coalesce((select coalesce(textbee_api_key, '') <> '' from org_integrations where org_id = p_org), false),
    'gmail', (select gmail_address from org_integrations where org_id = p_org and coalesce(gmail_app_password, '') <> ''))
  end;
$$;

-- Public "stop reminders" page (no sign-in): what to show, and the action itself.
create or replace function public.unsubscribe_info(p_token text) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('org', o.name, 'color', o.brand_color, 'logo', o.logo, 'phone', o.phone,
                            'off', c.data ? 'emailOptOut')
  from customers c join organizations o on o.id = c.org_id where c.unsub_token = p_token;
$$;
create or replace function public.unsubscribe(p_token text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  -- One switch for everything: automatic reminders off, and no more emails (campaigns included).
  update customers set
    data = case when data ? 'autoNotify'
      then jsonb_set(jsonb_set(data, '{autoNotify,on}', 'false'::jsonb, true), '{autoNotify,optedOutAt}', to_jsonb(to_char(now(), 'YYYY-MM-DD')), true)
      else data end || jsonb_build_object('emailOptOut', to_char(now(), 'YYYY-MM-DD')),
    updated_at = now()
  where unsub_token = p_token;
  return found;
end $$;

-- ---------------------------------------------------------------- permissions
revoke all on function public.claim_invites(), public.accept_invite(text), public.create_organization(text),
  public.add_member(uuid, text, text), public.admin_create_org(text, text),
  public.org_team(uuid), public.org_sms_configured(uuid),
  public.set_sms_integration(uuid, text, text), public.set_gmail_integration(uuid, text, text), public.org_integration_status(uuid) from public, anon;
grant execute on function public.set_sms_integration(uuid, text, text), public.set_gmail_integration(uuid, text, text), public.org_integration_status(uuid) to authenticated;
revoke all on function public.rotate_calendar_token(uuid) from public, anon;
grant execute on function public.rotate_calendar_token(uuid) to authenticated;
revoke all on function public.is_platform_admin(), public.org_role(uuid), public.is_member(uuid), public.is_org_admin(uuid), public.can_edit(uuid) from anon;
grant execute on function public.claim_invites(), public.accept_invite(text), public.create_organization(text),
  public.add_member(uuid, text, text), public.admin_create_org(text, text),
  public.org_team(uuid), public.org_sms_configured(uuid) to authenticated;
grant execute on function public.unsubscribe_info(text), public.unsubscribe(text) to anon, authenticated;

grant select, insert, update, delete on public.customers, public.memberships, public.invites, public.push_subs, public.platform_admin_emails to authenticated;
grant select, update on public.organizations, public.profiles to authenticated;
grant delete on public.organizations to authenticated;
grant select on public.notify_log, public.platform_admins to authenticated;
grant select, insert, update on public.platform_settings to authenticated;
grant insert, update on public.org_integrations to authenticated;

-- ================================================================ billing, company switches, terms
alter table public.organizations add column if not exists disabled boolean not null default false;
alter table public.profiles add column if not exists terms_version text;
alter table public.profiles add column if not exists terms_accepted_at timestamptz;

insert into public.platform_settings (key, value) values
  ('pricing', '{"currency":"cad","base_month":1900,"base_year":19000,"seat_month":500,"seat_year":5000,"included_users":3,"trial_days":30,"grace_days":14,"prices":{}}'::jsonb),
  ('legal', '{"name":"","email":"","terms_version":"2026-11-20"}'::jsonb)
on conflict (key) do nothing;

-- Secrets only the server reads (e.g. the platform's own Gmail for billing emails). No policies = no app access.
create table if not exists public.platform_secrets (key text primary key, value jsonb not null);
alter table public.platform_secrets enable row level security;

create table if not exists public.stripe_events (id text primary key, type text, created_at timestamptz not null default now());
alter table public.stripe_events enable row level security;

create table if not exists public.org_billing (
  org_id                 uuid primary key references public.organizations(id) on delete cascade,
  status                 text not null default 'trialing',   -- mirrors Stripe: trialing, active, past_due, unpaid, canceled, incomplete
  comp                   boolean not null default false,     -- free account, set by the platform admin
  trial_ends_at          timestamptz,
  plan_interval          text,                               -- month | year
  current_period_end     timestamptz,
  cancel_at_period_end   boolean not null default false,
  past_due_since         timestamptz,
  stripe_customer_id     text unique,
  stripe_subscription_id text unique,
  seats                  integer not null default 0,         -- extra users being billed
  updated_at             timestamptz not null default now()
);
alter table public.org_billing enable row level security;
drop policy if exists billing_read on public.org_billing;
create policy billing_read on public.org_billing for select to authenticated using (public.is_member(org_id));

create or replace function public.pricing() returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce((select value from platform_settings where key = 'pricing'), '{}'::jsonb);
$$;

-- Every new company starts on a free trial.
create or replace function public.start_trial() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into org_billing (org_id, status, trial_ends_at)
  values (new.id, 'trialing', now() + make_interval(days => coalesce((public.pricing() ->> 'trial_days')::int, 30)))
  on conflict (org_id) do nothing;
  return new;
end $$;
drop trigger if exists on_org_created on public.organizations;
create trigger on_org_created after insert on public.organizations for each row execute function public.start_trial();
insert into public.org_billing (org_id, status, trial_ends_at)
  select id, 'trialing', now() + make_interval(days => coalesce((public.pricing() ->> 'trial_days')::int, 30)) from public.organizations
  on conflict (org_id) do nothing;

/** disabled | free | trial | active | grace | locked */
create or replace function public.billing_state(o uuid) returns text
language sql stable security definer set search_path = public as $$
  select case
    when org.disabled then 'disabled'
    when b.org_id is null or b.comp then 'free'
    when b.status = 'active' then 'active'
    when b.status = 'trialing' and b.stripe_subscription_id is not null then 'active'
    when b.status = 'trialing' and coalesce(b.trial_ends_at, now()) > now() then 'trial'
    when b.status in ('past_due', 'unpaid', 'incomplete')
         and coalesce(b.past_due_since, b.updated_at) + make_interval(days => coalesce((public.pricing() ->> 'grace_days')::int, 14)) > now() then 'grace'
    else 'locked' end
  from organizations org left join org_billing b on b.org_id = org.id
  where org.id = o;
$$;
create or replace function public.org_readable(o uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_platform_admin() or coalesce(public.billing_state(o) <> 'disabled', false);
$$;
create or replace function public.org_writable(o uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_platform_admin() or coalesce(public.billing_state(o) in ('free', 'trial', 'active', 'grace'), false);
$$;

-- Customers: read while the company is enabled; change only while it's in good standing (locked = read-only).
drop policy if exists customers_read on public.customers;
create policy customers_read on public.customers for select to authenticated using (public.is_member(org_id) and public.org_readable(org_id));
drop policy if exists customers_insert on public.customers;
create policy customers_insert on public.customers for insert to authenticated with check (public.can_edit(org_id) and public.org_writable(org_id));
drop policy if exists customers_update on public.customers;
create policy customers_update on public.customers for update to authenticated using (public.can_edit(org_id) and public.org_writable(org_id)) with check (public.can_edit(org_id) and public.org_writable(org_id));
drop policy if exists customers_delete on public.customers;
create policy customers_delete on public.customers for delete to authenticated using (public.can_edit(org_id) and public.org_writable(org_id));

-- What the app shows on the Billing screen and in warning banners.
create or replace function public.org_billing_status(p_org uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select case when public.is_member(p_org) then jsonb_build_object(
    'state', public.billing_state(p_org),
    'status', b.status, 'comp', coalesce(b.comp, false), 'trial_ends_at', b.trial_ends_at, 'interval', b.plan_interval,
    'current_period_end', b.current_period_end, 'cancel_at_period_end', coalesce(b.cancel_at_period_end, false),
    'grace_ends_at', case when b.status in ('past_due', 'unpaid', 'incomplete')
      then coalesce(b.past_due_since, b.updated_at) + make_interval(days => coalesce((public.pricing() ->> 'grace_days')::int, 14)) end,
    'subscribed', b.stripe_subscription_id is not null,
    'members', (select count(*) from memberships m where m.org_id = p_org),
    'pricing', public.pricing() - 'prices')
  end
  from organizations org left join org_billing b on b.org_id = org.id where org.id = p_org;
$$;

-- Companies the daily job should serve (reminders pause while locked or disabled).
create or replace function public.active_org_ids() returns setof uuid
language sql stable security definer set search_path = public as $$
  select id from organizations where public.billing_state(id) in ('free', 'trial', 'active', 'grace');
$$;

-- Terms of Service / Privacy acceptance.
create or replace function public.accept_terms(p_version text) returns void
language sql security definer set search_path = public as $$
  update profiles set terms_version = p_version, terms_accepted_at = now() where id = auth.uid();
$$;

-- Platform admin switches.
create or replace function public.admin_set_comp(p_org uuid, p_free boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_platform_admin() then raise exception 'Platform admins only'; end if;
  insert into org_billing (org_id, comp) values (p_org, p_free) on conflict (org_id) do update set comp = excluded.comp, updated_at = now();
end $$;
create or replace function public.admin_set_disabled(p_org uuid, p_disabled boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_platform_admin() then raise exception 'Platform admins only'; end if;
  update organizations set disabled = p_disabled where id = p_org;
end $$;
create or replace function public.admin_set_trial(p_org uuid, p_ends timestamptz) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_platform_admin() then raise exception 'Platform admins only'; end if;
  insert into org_billing (org_id, status, trial_ends_at) values (p_org, 'trialing', p_ends)
  on conflict (org_id) do update set trial_ends_at = excluded.trial_ends_at,
    status = case when org_billing.stripe_subscription_id is null then 'trialing' else org_billing.status end, updated_at = now();
end $$;
create or replace function public.admin_set_pricing(p_pricing jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_platform_admin() then raise exception 'Platform admins only'; end if;
  update platform_settings set value = value || (p_pricing - 'prices') where key = 'pricing';
end $$;
create or replace function public.admin_set_legal(p_legal jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_platform_admin() then raise exception 'Platform admins only'; end if;
  insert into platform_settings (key, value) values ('legal', p_legal) on conflict (key) do update set value = platform_settings.value || excluded.value;
end $$;
create or replace function public.set_platform_gmail(p_address text, p_password text) returns void
language plpgsql security definer set search_path = public as $$
declare a text := lower(trim(coalesce(p_address, ''))); pw text := regexp_replace(coalesce(p_password, ''), '\s', '', 'g');
begin
  if not public.is_platform_admin() then raise exception 'Platform admins only'; end if;
  if a = '' then delete from platform_secrets where key = 'gmail'; return; end if;
  insert into platform_secrets (key, value) values ('gmail', jsonb_build_object('address', a, 'password', pw))
  on conflict (key) do update set value = jsonb_build_object('address', a, 'password',
    case when pw = '' then platform_secrets.value ->> 'password' else pw end);
end $$;
create or replace function public.platform_email_status() returns text
language sql stable security definer set search_path = public as $$
  select case when public.is_platform_admin() then (select value ->> 'address' from platform_secrets where key = 'gmail') end;
$$;

-- Admin lists, now with billing.
-- Activity: "last active" is recorded when someone opens the app (sign-ins alone miss people who stay signed in).
alter table public.profiles    add column if not exists last_seen_at timestamptz;
alter table public.memberships add column if not exists last_seen_at timestamptz;
create or replace function public.touch_seen(p_org uuid default null) returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then return; end if;
  update profiles set last_seen_at = now() where id = auth.uid();
  if p_org is not null then update memberships set last_seen_at = now() where org_id = p_org and user_id = auth.uid(); end if;
end $$;

drop function if exists public.admin_list_orgs();
create or replace function public.admin_list_orgs() returns table (id uuid, name text, brand_color text, onboarded boolean, created_at timestamptz,
  members bigint, pending_invites bigint, customers bigint, disabled boolean, state text, comp boolean, status text, trial_ends_at timestamptz,
  plan_interval text, current_period_end timestamptz, cancel_at_period_end boolean, past_due_since timestamptz, stripe_customer_id text, seats integer,
  last_active timestamptz)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_platform_admin() then raise exception 'Platform admins only'; end if;
  return query
    select o.id, o.name, o.brand_color, o.onboarded, o.created_at,
      (select count(*) from memberships m where m.org_id = o.id),
      (select count(*) from invites i where i.org_id = o.id and i.accepted_at is null),
      (select count(*) from customers c where c.org_id = o.id),
      o.disabled, public.billing_state(o.id), coalesce(b.comp, false), b.status, b.trial_ends_at, b.plan_interval, b.current_period_end,
      coalesce(b.cancel_at_period_end, false), b.past_due_since, b.stripe_customer_id, coalesce(b.seats, 0),
      (select max(m.last_seen_at) from memberships m where m.org_id = o.id)
    from organizations o left join org_billing b on b.org_id = o.id order by o.name;
end $$;
drop function if exists public.admin_list_users();
create or replace function public.admin_list_users() returns table (id uuid, email text, full_name text, created_at timestamptz, is_admin boolean, suspended boolean, orgs jsonb,
  last_sign_in_at timestamptz, last_seen_at timestamptz, email_confirmed_at timestamptz, terms_accepted_at timestamptz)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_platform_admin() then raise exception 'Platform admins only'; end if;
  return query
    select p.id, p.email, p.full_name, p.created_at,
      exists (select 1 from platform_admins a where a.user_id = p.id),
      coalesce((select u.banned_until > now() from auth.users u where u.id = p.id), false),
      coalesce((select jsonb_agg(jsonb_build_object('org_id', o.id, 'name', o.name, 'role', m.role, 'joined', m.created_at, 'last_seen', m.last_seen_at) order by o.name)
                from memberships m join organizations o on o.id = m.org_id where m.user_id = p.id), '[]'::jsonb),
      u.last_sign_in_at, p.last_seen_at, u.email_confirmed_at, p.terms_accepted_at
    from profiles p left join auth.users u on u.id = p.id order by p.created_at desc;
end $$;

-- QuickBooks Online connections. Tokens are only ever read by the reminder service (service role): no policies.
create table if not exists public.qb_connections (
  org_id            uuid primary key references public.organizations(id) on delete cascade,
  realm_id          text not null,
  company_name      text not null default '',
  environment       text not null default 'sandbox',
  access_token      text not null,
  refresh_token     text not null,
  access_expires_at timestamptz,
  refresh_expires_at timestamptz,
  status            text not null default 'connected' check (status in ('connected', 'expired', 'error')),
  last_error        text,
  connected_by      uuid references auth.users(id) on delete set null,
  connected_at      timestamptz not null default now(),
  last_sync_at      timestamptz,
  last_full_sync_at timestamptz,
  sync_started_at   timestamptz,
  last_result       jsonb,
  changes           jsonb not null default '[]'::jsonb
);
alter table public.qb_connections add column if not exists error_log jsonb not null default '[]'::jsonb;
create index if not exists qb_connections_realm_idx on public.qb_connections (realm_id);
alter table public.qb_connections enable row level security;

-- What the app shows about the connection (never the tokens).
create or replace function public.qb_status(p_org uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare q qb_connections;
begin
  if not (public.is_member(p_org) or public.is_platform_admin()) then raise exception 'Not a member of this company'; end if;
  select * into q from qb_connections where org_id = p_org;
  if not found then return null; end if;
  return jsonb_build_object('company_name', q.company_name, 'environment', q.environment, 'status', q.status, 'last_error', q.last_error,
    'connected_at', q.connected_at, 'last_sync_at', q.last_sync_at, 'last_result', q.last_result, 'changes', q.changes,
    'syncing', q.sync_started_at is not null and q.sync_started_at > now() - interval '10 minutes', 'error_log', q.error_log);
end $$;

-- Email campaigns: one email per customer, sent by the reminder service a batch at a time
-- (within the company's daily limit). Created and cancelled through the functions below.
create table if not exists public.campaigns (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references public.organizations(id) on delete cascade,
  created_by   uuid references auth.users(id) on delete set null,
  name         text not null default '',
  subject      text not null,
  body         text not null,
  audience     text not null default '',
  status       text not null default 'scheduled' check (status in ('scheduled', 'sending', 'sent', 'cancelled')),
  scheduled_at timestamptz not null default now(),
  created_at   timestamptz not null default now(),
  started_at   timestamptz,
  finished_at  timestamptz,
  total        integer not null default 0,
  sent         integer not null default 0,
  failed       integer not null default 0,
  skipped      integer not null default 0,
  last_error   text
);
alter table public.campaigns add column if not exists lock_until timestamptz;
create index if not exists campaigns_org_idx on public.campaigns (org_id, created_at desc);
create index if not exists campaigns_due_idx on public.campaigns (status, scheduled_at);
create table if not exists public.campaign_messages (
  id          bigint generated always as identity primary key,
  campaign_id uuid not null references public.campaigns(id) on delete cascade,
  org_id      uuid not null references public.organizations(id) on delete cascade,
  customer_id text not null,
  email       text not null,
  name        text not null default '',
  status      text not null default 'queued' check (status in ('queued', 'sent', 'failed', 'skipped')),
  error       text,
  sent_at     timestamptz,
  unique (campaign_id, customer_id)
);
create index if not exists campaign_messages_queue_idx on public.campaign_messages (campaign_id, status);
create index if not exists campaign_messages_org_sent_idx on public.campaign_messages (org_id, sent_at);
alter table public.campaigns enable row level security;
alter table public.campaign_messages enable row level security;
drop policy if exists campaigns_read on public.campaigns;
create policy campaigns_read on public.campaigns for select using (public.is_org_admin(org_id) or public.is_platform_admin());
drop policy if exists campaign_messages_read on public.campaign_messages;
create policy campaign_messages_read on public.campaign_messages for select using (public.is_org_admin(org_id) or public.is_platform_admin());
grant select on public.campaigns, public.campaign_messages to authenticated;

create or replace function public.create_campaign(p_org uuid, p_name text, p_subject text, p_body text, p_audience text, p_recipients jsonb, p_scheduled_at timestamptz default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare cid uuid; n int;
begin
  if not (public.is_org_admin(p_org) or public.is_platform_admin()) then raise exception 'Only company admins can send campaigns'; end if;
  if not public.org_writable(p_org) then raise exception 'This company is read-only right now'; end if;
  if coalesce(trim(p_subject), '') = '' or coalesce(trim(p_body), '') = '' then raise exception 'Add a subject and a message'; end if;
  n := jsonb_array_length(coalesce(p_recipients, '[]'::jsonb));
  if n = 0 then raise exception 'No one to send to'; end if;
  if n > 5000 then raise exception 'Up to 5,000 people per campaign'; end if;
  insert into campaigns (org_id, created_by, name, subject, body, audience, scheduled_at)
    values (p_org, auth.uid(), left(coalesce(p_name, ''), 120), left(p_subject, 200), left(p_body, 20000), left(coalesce(p_audience, ''), 200), coalesce(p_scheduled_at, now()))
    returning id into cid;
  -- one message per customer, and never two to the same address
  insert into campaign_messages (campaign_id, org_id, customer_id, email, name)
    select distinct on (lower(r->>'email')) cid, p_org, r->>'customer_id', lower(trim(r->>'email')), coalesce(r->>'name', '')
    from jsonb_array_elements(p_recipients) r
    where coalesce(r->>'customer_id', '') <> '' and (r->>'email') ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'
    on conflict do nothing;
  update campaigns set total = (select count(*) from campaign_messages where campaign_id = cid) where id = cid;
  return cid;
end $$;

create or replace function public.cancel_campaign(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare o uuid;
begin
  select org_id into o from campaigns where id = p_id;
  if o is null or not (public.is_org_admin(o) or public.is_platform_admin()) then raise exception 'Not allowed'; end if;
  update campaign_messages set status = 'skipped', error = 'Cancelled' where campaign_id = p_id and status = 'queued';
  update campaigns set status = 'cancelled', finished_at = now(),
    skipped = (select count(*) from campaign_messages where campaign_id = p_id and status = 'skipped')
    where id = p_id and status in ('scheduled', 'sending');
end $$;

-- Invitations that haven't been accepted yet, for the platform admin's Users tab.
create or replace function public.admin_list_invites() returns table (id uuid, email text, org_id uuid, org_name text, role text, created_at timestamptz, invited_by text)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_platform_admin() then raise exception 'Platform admins only'; end if;
  return query select i.id, i.email, o.id, o.name, i.role, i.created_at, p.email
    from invites i join organizations o on o.id = i.org_id left join profiles p on p.id = i.invited_by
    where i.accepted_at is null order by i.created_at desc;
end $$;

revoke all on function public.billing_state(uuid), public.org_readable(uuid), public.org_writable(uuid), public.org_billing_status(uuid), public.active_org_ids(),
  public.accept_terms(text), public.admin_set_comp(uuid, boolean), public.admin_set_disabled(uuid, boolean), public.admin_set_trial(uuid, timestamptz),
  public.admin_set_pricing(jsonb), public.admin_set_legal(jsonb), public.set_platform_gmail(text, text), public.platform_email_status(),
  public.admin_list_orgs(), public.admin_list_users(), public.admin_list_invites(), public.touch_seen(uuid), public.qb_status(uuid), public.create_campaign(uuid, text, text, text, text, jsonb, timestamptz), public.cancel_campaign(uuid), public.pricing() from public, anon;
grant execute on function public.billing_state(uuid), public.org_readable(uuid), public.org_writable(uuid), public.org_billing_status(uuid),
  public.accept_terms(text), public.admin_set_comp(uuid, boolean), public.admin_set_disabled(uuid, boolean), public.admin_set_trial(uuid, timestamptz),
  public.admin_set_pricing(jsonb), public.admin_set_legal(jsonb), public.set_platform_gmail(text, text), public.platform_email_status(),
  public.admin_list_orgs(), public.admin_list_users(), public.admin_list_invites(), public.touch_seen(uuid), public.qb_status(uuid), public.create_campaign(uuid, text, text, text, text, jsonb, timestamptz), public.cancel_campaign(uuid), public.pricing() to authenticated;
grant select on public.org_billing to authenticated;

-- The reminder service connects as service_role; make sure it can use everything above.
grant usage on schema public to service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role;
