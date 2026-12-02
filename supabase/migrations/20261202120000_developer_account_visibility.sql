-- Technical-owner visibility. Assign is_developer only from trusted SQL.
-- This migration does not create accounts or change credentials.
begin;

alter table public.app_users
  add column if not exists is_developer boolean not null default false;

-- Browser roles must use the authenticated RPCs, never write the marker directly.
alter table public.app_users enable row level security;
revoke all on public.app_users from public, anon, authenticated;
revoke insert (is_developer), update (is_developer) on public.app_users from public, anon, authenticated;

create or replace function public.public_user(user_value public.app_users)
returns jsonb
language sql
immutable
set search_path = public
as $$
  select jsonb_build_object(
    'id', user_value.id,
    'full_name', user_value.full_name,
    'username', user_value.username,
    'role', user_value.role,
    'permissions', coalesce(user_value.permissions, '[]'::jsonb),
    'is_developer', user_value.is_developer,
    'is_active', user_value.is_active,
    'last_login_at', user_value.last_login_at,
    'created_at', user_value.created_at,
    'updated_at', user_value.updated_at
  );
$$;

create or replace function public.list_users(auth_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare actor public.app_users;
begin
  actor := public.require_boss(auth_token);
  return (
    select coalesce(jsonb_agg(public.public_user(u) order by u.full_name), '[]'::jsonb)
    from public.app_users u
    where not u.is_developer or actor.is_developer
  );
end;
$$;

-- Remove the obsolete overload so every user-management path uses these guards.
drop function if exists public.save_user(text, uuid, text, text, text, text, boolean);

create or replace function public.save_user(
  auth_token text,
  id uuid,
  full_name text,
  username text,
  pin text default '',
  role text default 'waiter',
  is_active boolean default true,
  permissions jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  actor public.app_users;
  saved public.app_users;
  current_row public.app_users;
  clean_role text := case when $6 in ('boss', 'admin', 'waiter') then $6 else 'waiter' end;
  clean_permissions jsonb := case when $6 = 'admin' and jsonb_typeof(coalesce($8, '[]'::jsonb)) = 'array' then coalesce($8, '[]'::jsonb) else '[]'::jsonb end;
begin
  actor := public.require_boss($1);
  -- Serialize account mutations so simultaneous changes cannot remove both bosses.
  perform pg_advisory_xact_lock(20261202, 120000);
  actor := public.require_boss($1);
  select u.* into current_row from public.app_users u where u.id = $2;
  if current_row.is_developer and not actor.is_developer then
    raise exception 'No puedes modificar esta cuenta.';
  end if;

  if trim($3) = '' or lower(trim($4)) !~ '^[a-z0-9._-]{3,40}$' then raise exception 'Nombre o usuario invalido.'; end if;
  if $5 <> '' and $5 !~ '^[0-9]{4,12}$' then raise exception 'El PIN debe tener entre 4 y 12 digitos.'; end if;
  if clean_role = 'admin' and jsonb_array_length(clean_permissions) = 0 then raise exception 'Selecciona al menos una seccion para el Administrador.'; end if;
  if current_row.id is null and $5 = '' then raise exception 'El PIN es obligatorio para un usuario nuevo.'; end if;
  if current_row.role = 'boss' and not current_row.is_developer
     and (clean_role <> 'boss' or not $7)
     and not exists(
       select 1 from public.app_users u
       where u.id <> current_row.id and u.role = 'boss' and u.is_active and not u.is_developer
     ) then
    raise exception 'No puedes desactivar o cambiar el rol del ultimo Jefe.';
  end if;

  insert into public.app_users(id, full_name, username, pin_hash, role, is_active, permissions)
  values ($2, trim($3), lower(trim($4)), crypt($5, gen_salt('bf', 10)), clean_role, $7, clean_permissions)
  on conflict on constraint app_users_pkey do update set
    full_name = excluded.full_name,
    username = excluded.username,
    role = excluded.role,
    is_active = excluded.is_active,
    permissions = excluded.permissions,
    pin_hash = case when $5 <> '' then crypt($5, gen_salt('bf', 10)) else app_users.pin_hash end
  returning * into saved;
  return public.public_user(saved);
exception when unique_violation then
  raise exception 'Ese nombre de usuario ya esta en uso.';
end;
$$;

create or replace function public.delete_user(auth_token text, user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare actor public.app_users; target public.app_users;
begin
  actor := public.require_boss(auth_token);
  perform pg_advisory_xact_lock(20261202, 120000);
  actor := public.require_boss($1);
  select * into target from public.app_users where id = user_id;
  if target.id is null then return jsonb_build_object('deleted', false, 'reason', 'not_found'); end if;
  if target.is_developer and not actor.is_developer then
    raise exception 'No puedes eliminar esta cuenta.';
  end if;
  if target.id = actor.id then raise exception 'No puedes eliminar tu propio usuario mientras tienes la sesion abierta.'; end if;
  if target.role = 'boss' and target.is_active and not target.is_developer
     and not exists(
       select 1 from public.app_users u
       where u.id <> target.id and u.role = 'boss' and u.is_active and not u.is_developer
     ) then
    raise exception 'No puedes eliminar el ultimo Jefe activo.';
  end if;
  delete from public.app_users where id = target.id;
  return jsonb_build_object('deleted', true, 'id', target.id, 'full_name', target.full_name);
end;
$$;

grant execute on function public.list_users(text) to anon, authenticated;
grant execute on function public.save_user(text, uuid, text, text, text, text, boolean, jsonb) to anon, authenticated;
grant execute on function public.delete_user(text, uuid) to anon, authenticated;

-- NULL hashes must never authorize a session. Keep the existing login flow.
create or replace function public.login(username text, pin text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  normalized text := lower(trim($1));
  found_user public.app_users;
  attempt public.login_attempts;
  raw_token text;
  expiry timestamptz := now() + interval '12 hours';
begin
  if normalized is null or normalized = '' then return null; end if;
  select a.* into attempt from public.login_attempts a where a.username = normalized;
  if attempt.blocked_until > now() then return null; end if;

  select u.* into found_user
  from public.app_users u
  where u.username = normalized and u.is_active
  limit 1;

  if found_user.id is null or $2 is null or $2 = ''
     or (crypt($2, found_user.pin_hash) = found_user.pin_hash) is not true then
    insert into public.login_attempts(username, attempts, blocked_until)
    values (normalized, 1, null)
    on conflict on constraint login_attempts_pkey do update set
      attempts = case when login_attempts.blocked_until <= now() then 1 else login_attempts.attempts + 1 end,
      blocked_until = case when login_attempts.attempts + 1 >= 8 then now() + interval '5 minutes' else login_attempts.blocked_until end,
      updated_at = now();
    return null;
  end if;

  delete from public.login_attempts a where a.username = normalized;
  delete from public.auth_sessions s where s.expires_at <= now();
  raw_token := encode(gen_random_bytes(32), 'hex');
  insert into public.auth_sessions(user_id, token_hash, expires_at)
  values (found_user.id, encode(digest(raw_token, 'sha256'), 'hex'), expiry);
  update public.app_users u set last_login_at = now() where u.id = found_user.id returning u.* into found_user;
  return jsonb_build_object('token', raw_token, 'expires_at', expiry, 'user', public.public_user(found_user));
end;
$$;

grant execute on function public.login(text, text) to anon, authenticated;

notify pgrst, 'reload schema';

commit;
