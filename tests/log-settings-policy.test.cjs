const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const policy = fs.readFileSync(path.join(__dirname, '../supabase/REDUCIR-LOGS.sql'), 'utf8');

test('log policy reduces explicit debug overrides and leaves errors, audit and existing normal defaults intact', async () => {
  const db = new PGlite();
  try {
    await db.exec(`create role authenticator; create role anon; create role authenticated; create role service_role;
      alter role authenticator set log_statement='all';
      alter role authenticator set log_duration='on';
      alter role authenticator set log_min_duration_statement='50ms';
      alter role authenticator set log_min_messages='debug1';
      alter role authenticator set log_min_error_statement='error';
      alter role authenticator set "pgaudit.log"='write,ddl';
      alter role anon set log_statement='ddl';
      alter role authenticated set log_min_duration_statement='-1';
      alter role service_role set log_min_duration_statement='2000ms';`);
    await db.exec(policy);
    const configs = async role => (await db.query('select rolconfig from pg_roles where rolname=$1', [role])).rows[0].rolconfig;
    const active = await configs('authenticator');
    for(const config of ['log_statement=mod','log_duration=off','log_min_duration_statement=1000ms','log_min_messages=warning','log_min_error_statement=error','pgaudit.log=write,ddl'])assert.ok(active.includes(config),config);
    assert.deepEqual(await configs('anon'),['log_statement=ddl']);
    assert.deepEqual(await configs('authenticated'),['log_min_duration_statement=-1']);
    assert.deepEqual(await configs('service_role'),['log_min_duration_statement=2000ms']);
    await db.exec(policy);
    assert.deepEqual(await configs('authenticator'),active,'Reapplying should not modify normal settings further.');
  } finally { await db.close(); }
});
