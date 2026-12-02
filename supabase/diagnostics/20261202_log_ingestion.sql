-- Read only. Run in SQL Editor for the shared BCA/Offline project.
-- Do not paste credentials or raw request bodies into a diagnostic report.
select name, setting, unit, source, context
from pg_settings
where name in ('log_statement','log_duration','log_min_duration_statement',
  'log_min_messages','log_connections','log_disconnections','log_lock_waits',
  'log_min_error_statement','pgaudit.log','pgaudit.role','auto_explain.log_min_duration')
order by name;

select r.rolname, s.setdatabase, config
from pg_db_role_setting s
join pg_roles r on r.oid=s.setrole
cross join lateral unnest(s.setconfig) config
where r.rolname in ('authenticator','anon','authenticated','service_role','postgres')
  and config ~ '^(log_|pgaudit\.|auto_explain\.)'
order by r.rolname, s.setdatabase, config;

-- Rank normalized API query patterns without returning their SQL/parameters.
-- These are cumulative counters since the last statistics reset, not log bytes.
select queryid, calls, round(total_exec_time::numeric,2) as total_ms,
  round(mean_exec_time::numeric,2) as mean_ms, rows
from extensions.pg_stat_statements
order by calls desc limit 20;
