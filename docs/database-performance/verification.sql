-- Run manually at the start and end of each comparison window. Export each result.
-- pg_stat_statements must already be installed. This script changes no statistics.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL search_path = pg_catalog, public, extensions;

SELECT transaction_timestamp() AS captured_at, current_database() AS database,
       current_setting('server_version') AS server_version,
       pg_postmaster_start_time() AS server_started,
       d.stats_reset AS database_stats_reset,
       current_setting('track_functions') AS track_functions,
       current_setting('pg_stat_statements.track', true) AS statement_tracking,
       to_regclass('cron.job') IS NOT NULL AS has_pg_cron
FROM pg_stat_database d WHERE d.datname = current_database();

SELECT transaction_timestamp() AS captured_at, stats_reset, dealloc
FROM pg_stat_statements_info;

WITH classified AS (
 SELECT s.*,
   CASE
     WHEN query ~* '\mset_config\M' AND query ~* '(request\.|role)' THEN 'request initialization candidate'
     WHEN query ~* '\m(event_registration_table|event_registration_page|registration_availability_status|public_registration_open|announcement_refresh_token|event_library_date_page|get_my_access|has_perm|has_permission_for_user|claim_social_posts|recover_stuck_social_posts)\M'
       THEN (regexp_match(query, '(event_registration_table|event_registration_page|registration_availability_status|public_registration_open|announcement_refresh_token|event_library_date_page|get_my_access|has_perm|has_permission_for_user|claim_social_posts|recover_stuck_social_posts)', 'i'))[1]
     WHEN query ~* '\mnotifications\M' THEN 'notifications'
     WHEN query ~* '\mevent_registrations\M' THEN 'registration table access'
     WHEN query ~* '(auth\.)?sessions' THEN 'session lookup candidate'
     ELSE 'other'
   END AS operation
 FROM pg_stat_statements s
 WHERE s.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
)
SELECT transaction_timestamp() AS captured_at, userid, dbid, queryid, toplevel, operation,
       calls, total_plan_time, total_exec_time, rows, shared_blks_hit, shared_blks_read,
       temp_blks_read, temp_blks_written
FROM classified
ORDER BY calls DESC;

SELECT transaction_timestamp() AS captured_at, relid, indexrelid, relname, indexrelname,
       idx_scan, idx_tup_read, idx_tup_fetch
FROM pg_stat_user_indexes WHERE schemaname = 'public'
ORDER BY relname, indexrelname;

SELECT transaction_timestamp() AS captured_at, relid, relname, seq_scan, seq_tup_read, idx_scan,
       n_live_tup, n_dead_tup, n_tup_ins, n_tup_upd, n_tup_del, last_autoanalyze
FROM pg_stat_user_tables WHERE schemaname = 'public'
ORDER BY relname;

-- A missing row or zero count may mean the function is untracked or inlined.
SELECT transaction_timestamp() AS captured_at, funcid, schemaname, funcname, calls, total_time, self_time
FROM pg_stat_user_functions WHERE schemaname IN ('public', 'wmcc_authz')
ORDER BY calls DESC;

SELECT transaction_timestamp() AS captured_at, backend_type, application_name, state,
       wait_event_type, wait_event, count(*) AS connections
FROM pg_stat_activity WHERE datname = current_database()
GROUP BY backend_type, application_name, state, wait_event_type, wait_event
ORDER BY connections DESC;

SELECT pid, query_id, application_name, state, wait_event_type, wait_event,
       clock_timestamp() - query_start AS query_age,
       clock_timestamp() - xact_start AS transaction_age, pg_blocking_pids(pid) AS blocking_pids
FROM pg_stat_activity
WHERE datname = current_database() AND pid <> pg_backend_pid()
  AND (state = 'active' OR xact_start IS NOT NULL)
ORDER BY query_start NULLS LAST;

-- Compare this inventory with staging before applying or rolling back migrations.
SELECT schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
FROM pg_policies WHERE schemaname = 'public' ORDER BY tablename, policyname;

SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS arguments,
       pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS security_definer,
       p.provolatile, p.proconfig, p.proacl, md5(pg_get_functiondef(p.oid)) AS definition_hash
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname IN ('public','wmcc_authz') AND p.prokind = 'f'
ORDER BY 1,2,3;

SELECT schemaname, tablename, indexname, indexdef
FROM pg_indexes WHERE schemaname = 'public' ORDER BY tablename, indexname;

SELECT event_object_schema, event_object_table, trigger_name, action_timing, event_manipulation, action_statement
FROM information_schema.triggers WHERE event_object_schema = 'public'
ORDER BY event_object_table, trigger_name, event_manipulation;
COMMIT;
