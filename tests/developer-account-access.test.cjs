const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, before, after } = require('node:test');
const { PGlite } = require('@electric-sql/pglite');
const { pgcrypto } = require('@electric-sql/pglite/contrib/pgcrypto');

const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const migrationPath = 'supabase/migrations/20261202120000_developer_account_visibility.sql';
const baselineOnly = process.env.DEVELOPER_ACCESS_BASELINE === '1';
const db = new PGlite({ extensions: { pgcrypto } });
const ids = {
  boss: '10000000-0000-4000-8000-000000000001',
  otherBoss: '10000000-0000-4000-8000-000000000002',
  developer: '10000000-0000-4000-8000-000000000003',
  admin: '10000000-0000-4000-8000-000000000004',
  waiter: '10000000-0000-4000-8000-000000000005',
  fresh: '10000000-0000-4000-8000-000000000006'
};
const call = async (sql, args = []) => (await db.query(sql, args)).rows[0].result;
const list = (token) => call('select public.list_users($1) result', [token]);
const save = (token, id, overrides = {}) => call(
  'select public.save_user($1,$2,$3,$4,$5,$6,$7,$8::jsonb) result',
  [token, id, overrides.name || 'Updated User', overrides.username || 'updated.user', overrides.pin ?? '',
    overrides.role || 'waiter', overrides.active ?? true, JSON.stringify(overrides.permissions || [])]
);
const remove = (token, id) => call('select public.delete_user($1,$2) result', [token, id]);
const rejects = async (operation, pattern) => {
  await db.exec('savepoint expected_error');
  try { await assert.rejects(operation, pattern); }
  finally { await db.exec('rollback to savepoint expected_error; release savepoint expected_error'); }
};
const withRollback = (body) => async () => {
  await db.exec('begin');
  try { await body(); } finally { await db.exec('rollback'); }
};

// Run the actual historical bootstrap functions, rather than duplicating auth rules.
const bootstrapFunction = (name) => {
  const sql = read('supabase/backups/schema_2026-09-03.sql');
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION "public"."${name}"(`);
  assert.ok(start >= 0, `Bootstrap function ${name} exists`);
  const end = sql.indexOf('$$;', sql.indexOf('AS $$', start));
  assert.ok(end > start);
  return sql.slice(start, end + 3);
};

before(async () => {
  await db.exec(`
    create role anon; create role authenticated; create schema extensions;
    create extension pgcrypto with schema extensions;
    create table public.app_users (
      id uuid primary key default gen_random_uuid(), full_name text not null,
      username text not null unique check (username ~ '^[a-z0-9._-]{3,40}$'),
      pin_hash text not null, role text not null default 'waiter',
      is_active boolean not null default true, last_login_at timestamptz,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
      constraint app_users_role_check check (role in ('admin','waiter'))
    );
    alter table public.app_users enable row level security;
    create table public.auth_sessions (
      id uuid primary key default gen_random_uuid(), user_id uuid references public.app_users(id) on delete cascade,
      token_hash text not null unique, expires_at timestamptz not null,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now()
    );
    create table public.login_attempts (
      username text primary key, attempts integer not null default 0, blocked_until timestamptz,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now()
    );
  `);
  for (const name of ['request_header', 'app_user_for_token', 'require_app_user', 'public_user', 'get_current_user']) {
    await db.exec(bootstrapFunction(name));
  }
  await db.exec(read('supabase/migrations/20260903210000_user_management_fix.sql'));
  // Offline shares the production boss schema, but its local historical migration
  // omits this role upgrade. This is a production-shaped fixture, not a new role migration.
  const rolesFile = path.join(root, 'supabase/migrations/20260923190000_roles_permissions.sql');
  let roleSql;
  if (fs.existsSync(rolesFile)) {
    roleSql = fs.readFileSync(rolesFile, 'utf8');
  } else {
    const schema = read('supabase/schema.sql');
    const start = schema.indexOf('-- Roles Jefe');
    if (start >= 0) roleSql = schema.slice(start);
    else {
      await db.exec(`
        alter table public.app_users add column permissions jsonb not null default '[]'::jsonb;
        alter table public.app_users drop constraint app_users_role_check;
        alter table public.app_users add constraint app_users_role_check check (role in ('boss','admin','waiter'));
      `);
      await db.exec(bootstrapFunction('require_admin').replaceAll('"require_admin"', '"require_boss"').replaceAll("'admin'", "'boss'"));
    }
  }
  if (roleSql) await db.exec(`${roleSql.slice(0, roleSql.indexOf('-- Separa crear/editar'))}\ncommit;`);
  if (baselineOnly) {
    // Seed the proposed metadata against legacy RPCs to demonstrate the disclosure
    // and mutation bugs before applying the new production migration.
    await db.exec('alter table public.app_users add column is_developer boolean not null default false');
  } else {
    await db.exec(read(migrationPath));
  }
  for (const [key, role] of [['boss','boss'], ['otherBoss','boss'], ['developer','boss'], ['admin','admin'], ['waiter','waiter']]) {
    await db.query(`insert into public.app_users(id,full_name,username,pin_hash,role,permissions,is_developer)
      values($1,$2,$2,extensions.crypt('8642',extensions.gen_salt('bf',4)),$3,$4::jsonb,$5)`,
    [ids[key], key.toLowerCase(), role, JSON.stringify(role === 'admin' ? ['income'] : []), key === 'developer']);
    await db.query(`insert into public.auth_sessions(user_id,token_hash,expires_at)
      values($1,encode(extensions.digest($2,'sha256'),'hex'),now()+interval '1 hour')`, [ids[key], key]);
  }
});

after(async () => { await db.close(); });

test('missing, empty and wrong PIN cannot issue a session for any account', withRollback(async () => {
  for (const username of ['developer', 'boss', 'waiter']) {
    const before = (await db.query('select count(*)::int n from public.auth_sessions')).rows[0].n;
    for (const pin of [null, '', '0000']) {
      assert.equal(await call('select public.login($1,$2) result', [username, pin]), null);
    }
    assert.equal((await db.query('select count(*)::int n from public.auth_sessions')).rows[0].n, before);
    assert.equal((await db.query('select last_login_at from public.app_users where username=$1', [username])).rows[0].last_login_at, null);
  }
}));

test('ordinary bosses cannot discover the developer in account listings', withRollback(async () => {
  const users = await list('boss');
  assert.deepEqual(users.map((user) => user.id).sort(), [ids.boss, ids.otherBoss, ids.admin, ids.waiter].sort());
  assert.ok(users.every((user) => user.is_developer === false));
}));

test('developer sees every account and normal current-user serialization preserves its flag', withRollback(async () => {
  assert.equal((await list('developer')).length, 5);
  const current = await call('select public.get_current_user($1) result', ['developer']);
  assert.equal(current.is_developer, true);
  assert.equal(current.role, 'boss');
  assert.equal(current.pin_hash, undefined);
}));

test('listing keeps real session and boss authorization, including expiration and inactive accounts', withRollback(async () => {
  for (const token of ['', 'forged', 'admin', 'waiter']) await rejects(() => list(token));
  await db.query("update public.auth_sessions set expires_at=now()-interval '1 second' where user_id=$1", [ids.boss]);
  await rejects(() => list('boss'));
  await db.query('update public.app_users set is_active=false where id=$1', [ids.developer]);
  await rejects(() => list('developer'));
}));

test('normal login verifies the existing PIN hash for developer and ordinary accounts', withRollback(async () => {
  for (const username of ['developer', 'boss', 'waiter']) {
    assert.equal(await call('select public.login($1,$2) result', [username, '0000']), null);
    const loggedIn = await call('select public.login($1,$2) result', [username, '8642']);
    assert.equal(loggedIn.user.username, username);
    assert.equal(loggedIn.user.is_developer, username === 'developer');
    assert.ok(loggedIn.token.length > 32);
    assert.equal((await call('select public.get_current_user($1) result', [loggedIn.token])).id, loggedIn.user.id);
  }
}));

test('null, empty, malformed and incorrect PINs create no session or login timestamp for any account', withRollback(async () => {
  for (const username of ['developer', 'boss']) {
    for (const pin of [null, '', 'bad', '0000', '8642wrong']) {
      const sessionsBefore = (await db.query('select count(*)::int n from public.auth_sessions')).rows[0].n;
      const result = await call('select public.login($1,$2) result', [username, pin]);
      const sessionsAfter = (await db.query('select count(*)::int n from public.auth_sessions')).rows[0].n;
      const { last_login_at } = (await db.query('select last_login_at from public.app_users where username=$1', [username])).rows[0];
      assert.equal(result, null, `${username}: rejected ${pin === null ? 'SQL NULL' : 'invalid'} PIN`);
      assert.equal(sessionsAfter, sessionsBefore, 'Rejected credentials never create sessions');
      assert.equal(last_login_at, null, 'Rejected credentials never update login time');
    }
    const valid = await call('select public.login($1,$2) result', [username, '8642']);
    assert.equal(valid.user.username, username);
  }
  assert.equal(await call('select public.login($1,$2) result', [null, '8642']), null);
  assert.equal(await call('select public.login($1,$2) result', ['missing.user', null]), null);
}));

test('failed PINs still enforce the existing eight-attempt login limit', withRollback(async () => {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    assert.equal(await call('select public.login($1,$2) result', ['boss', '0000']), null);
  }
  assert.equal(await call('select public.login($1,$2) result', ['boss', '8642']), null);
  const attempts = (await db.query("select attempts,blocked_until > now() blocked from public.login_attempts where username='boss'")).rows[0];
  assert.deepEqual(attempts, { attempts: 8, blocked: true });
}));

test('account management serializes its guards without a table lock that conflicts with login', withRollback(async () => {
  await save('boss', ids.fresh, { pin: '4567' });
  const saveLock = (await db.query(`select count(*)::int n from pg_locks where locktype='advisory' and pid=pg_backend_pid() and granted`)).rows[0].n;
  assert.equal(saveLock, 1, 'User management acquires its shared transaction advisory lock');
  const tableLocks = (await db.query(`select mode from pg_locks where relation='public.app_users'::regclass and pid=pg_backend_pid() and mode in ('ShareRowExclusiveLock','ExclusiveLock','AccessExclusiveLock')`)).rows;
  assert.deepEqual(tableLocks, [], 'Management does not take a heavyweight table lock');
  const loggedIn = await call('select public.login($1,$2) result', ['developer', '8642']);
  assert.equal(loggedIn.user.is_developer, true);
  await remove('boss', ids.fresh);
  assert.equal((await db.query(`select count(*)::int n from pg_locks where locktype='advisory' and pid=pg_backend_pid() and granted`)).rows[0].n, 1, 'Save and delete share one lock key');
}));

test('non-developer boss cannot save a hidden account by guessed ID', withRollback(async () => {
  await rejects(() => save('boss', ids.developer, { pin: '4567' }));
  const row = (await db.query('select username,role,is_active,is_developer from public.app_users where id=$1', [ids.developer])).rows[0];
  assert.deepEqual(row, { username: 'developer', role: 'boss', is_active: true, is_developer: true });
}));

test('non-developer boss cannot delete a hidden account by guessed ID', withRollback(async () => {
  await rejects(() => remove('boss', ids.developer));
  assert.equal((await db.query('select count(*)::int n from public.app_users where id=$1', [ids.developer])).rows[0].n, 1);
}));

test('last operational boss cannot be demoted or disabled while only a hidden boss remains', withRollback(async () => {
  await db.query('delete from public.app_users where id=$1', [ids.otherBoss]);
  await rejects(() => save('boss', ids.boss, { role: 'admin', permissions: ['income'] }), /ultimo Jefe/i);
  await rejects(() => save('developer', ids.boss, { role: 'boss', active: false }), /ultimo Jefe/i);
  assert.equal((await db.query('select role,is_active from public.app_users where id=$1', [ids.boss])).rows[0].role, 'boss');
}));

test('developer cannot delete the last operational boss', withRollback(async () => {
  await db.query('delete from public.app_users where id=$1', [ids.otherBoss]);
  await rejects(() => remove('developer', ids.boss), /ultimo Jefe/i);
}));

test('developer can manage its own profile without losing its SQL-assigned flag', withRollback(async () => {
  const saved = await save('developer', ids.developer, { name: 'Technical Owner', username: 'technical.owner', role: 'boss' });
  assert.equal(saved.is_developer, true);
  assert.equal(saved.full_name, 'Technical Owner');
  await rejects(() => remove('developer', ids.developer), /propio usuario/i);
}));

test('ordinary account create, permissions, edit, PIN retention and delete remain available to boss', withRollback(async () => {
  const created = await save('boss', ids.fresh, { name: ' New Admin ', username: ' NEW.ADMIN ', role: 'admin', permissions: ['income'], pin: '4567' });
  assert.equal(created.username, 'new.admin');
  assert.equal(created.full_name, 'New Admin');
  assert.deepEqual(created.permissions, ['income']);
  assert.equal(created.is_developer, false);
  const hash = (await db.query('select pin_hash from public.app_users where id=$1', [ids.fresh])).rows[0].pin_hash;
  await save('boss', ids.fresh, { role: 'waiter' });
  assert.equal((await db.query('select pin_hash from public.app_users where id=$1', [ids.fresh])).rows[0].pin_hash, hash);
  assert.equal((await remove('boss', ids.fresh)).deleted, true);
  assert.equal((await remove('boss', ids.fresh)).deleted, false);
  assert.equal((await save('boss', ids.otherBoss, { role: 'waiter' })).role, 'waiter');
}));

test('forged flags cannot promote users through RPC arguments, session headers or direct client SQL', withRollback(async () => {
  await rejects(() => db.query(`select public.save_user(auth_token=>$1,id=>$2,full_name=>'Forged',username=>'forged',pin=>'4567',is_developer=>true)`, ['boss', ids.fresh]));
  await db.query("select set_config('request.headers',$1,true)", [JSON.stringify({ 'x-app-token': 'boss', is_developer: true })]);
  assert.ok(!(await list('boss')).some((row) => row.id === ids.developer));
  for (const role of ['anon', 'authenticated']) {
    // Failed statements abort transactions, so each adversarial write gets a savepoint.
    for (const sql of [
      `update public.app_users set is_developer=true where id='${ids.boss}'`,
      `insert into public.app_users(full_name,username,pin_hash,role,is_developer) values('Forged','forged','unused','boss',true)`
    ]) {
      await db.exec('savepoint client_write');
      await db.exec(`set local role ${role}`);
      await rejects(() => db.exec(sql));
      await db.exec('rollback to savepoint client_write');
    }
  }
  assert.equal((await db.query('select is_developer from public.app_users where id=$1', [ids.boss])).rows[0].is_developer, false);
}));

test('browser database roles can manage ordinary accounts through guarded security-definer RPCs', withRollback(async () => {
  for (const role of ['anon', 'authenticated']) {
    await db.exec(`set local role ${role}`);
    assert.equal((await list('boss')).length, 4);
    assert.equal((await save('boss', ids.fresh, { pin: '4567' })).is_developer, false);
    await rejects(() => save('boss', ids.developer));
    await rejects(() => remove('boss', ids.developer));
    assert.equal((await remove('boss', ids.fresh)).deleted, true);
    await db.exec('reset role');
  }
}));

test('save and delete continue rejecting unauthorized and ordinary non-boss actors', withRollback(async () => {
  for (const token of ['forged', 'admin', 'waiter']) {
    await rejects(() => save(token, ids.waiter));
    await rejects(() => remove(token, ids.waiter));
  }
  await rejects(() => save('boss', ids.fresh), /PIN.*obligatorio/i);
  await rejects(() => save('boss', ids.fresh, { pin: 'bad' }), /PIN/i);
  await rejects(() => save('boss', ids.fresh, { pin: '4567', role: 'admin' }), /seccion/i);
  await rejects(() => remove('boss', ids.boss), /propio usuario/i);
}));

test('migration reapplies without changing users, credentials, flags or last-boss behavior', withRollback(async () => {
  if (baselineOnly) return;
  const beforeRows = (await db.query('select * from public.app_users order by id')).rows;
  // The migration has its own transaction, so reapply outside this test rollback.
  await db.exec('rollback');
  await db.exec(read(migrationPath));
  await db.exec('begin');
  assert.deepEqual((await db.query('select * from public.app_users order by id')).rows, beforeRows);
  assert.equal((await list('boss')).length, 4);
  assert.equal((await list('developer')).length, 5);
  const column = (await db.query(`select is_nullable,column_default from information_schema.columns where table_schema='public' and table_name='app_users' and column_name='is_developer'`)).rows[0];
  assert.equal(column.is_nullable, 'NO');
  assert.equal(column.column_default, 'false');
}));
