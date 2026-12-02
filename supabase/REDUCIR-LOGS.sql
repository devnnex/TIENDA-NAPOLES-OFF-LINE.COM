-- Optional conservative policy for explicit verbose overrides on API roles.
-- Read diagnostics/20261202_log_ingestion.sql first. Does not remove old logs,
-- disable pgAudit, suppress errors/warnings, or change application data.
-- Leaves platform defaults, global settings and database-specific overrides alone.
begin;

-- Save this result to restore any changed overrides later.
select r.rolname, config,
  format('alter role %I set %I = %L;', r.rolname,
    split_part(config,'=',1), substring(config from position('=' in config)+1)) as restore_sql
from pg_db_role_setting s join pg_roles r on r.oid=s.setrole
cross join lateral unnest(s.setconfig) config
where s.setdatabase=0 and r.rolname in ('authenticator','anon','authenticated','service_role')
  and config ~ '^(log_statement|log_duration|log_min_duration_statement|log_min_messages)=';

do $reduce_verbose_api_logs$
declare item record; name text; value text; threshold numeric;
begin
  for item in
    select r.rolname, config from pg_db_role_setting s
    join pg_roles r on r.oid=s.setrole
    cross join lateral unnest(s.setconfig) config
    where s.setdatabase=0 and r.rolname in ('authenticator','anon','authenticated','service_role')
  loop
    name := split_part(item.config,'=',1);
    value := substring(item.config from position('=' in item.config)+1);
    if name='log_statement' and value='all' then
      -- Keep statements that modify data; stop logging every SELECT.
      execute format('alter role %I set log_statement = %L',item.rolname,'mod');
    elsif name='log_duration' and lower(value) in ('on','true','1') then
      execute format('alter role %I set log_duration = %L',item.rolname,'off');
    elsif name='log_min_duration_statement' and value ~ '^[0-9]+(ms)?$' then
      threshold := regexp_replace(value,'ms$','')::numeric;
      if threshold < 1000 then
        execute format('alter role %I set log_min_duration_statement = %L',item.rolname,'1000ms');
      end if;
    elsif name='log_min_messages' and lower(value) in ('debug1','debug2','debug3','debug4','debug5','info','notice') then
      execute format('alter role %I set log_min_messages = %L',item.rolname,'warning');
    end if;
  end loop;
end;
$reduce_verbose_api_logs$;

notify pgrst, 'reload config';
commit;
