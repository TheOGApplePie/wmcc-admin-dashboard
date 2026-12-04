-- Paste matching exported counters from verification.sql into the two JSON arrays below.
-- Label keys consistently, for example index:782:905 or statement:5:16384:42:true.
-- Set the actual UTC capture timestamps. Start a new window after resets or restarts.
WITH input AS (
 SELECT '2026-11-27 15:00:00+00'::timestamptz AS started_at,
        '2026-11-27 15:30:00+00'::timestamptz AS ended_at,
        '[]'::jsonb AS start_rows, -- [{"key":"index:782:905","counter":120,"exec_ms":null}]
        '[]'::jsonb AS end_rows    -- [{"key":"index:782:905","counter":180,"exec_ms":null}]
), start_counts AS (
 SELECT counter.* FROM input CROSS JOIN LATERAL
 jsonb_to_recordset(start_rows) AS counter(key text, counter bigint, exec_ms numeric)
), end_counts AS (
 SELECT counter.* FROM input CROSS JOIN LATERAL
 jsonb_to_recordset(end_rows) AS counter(key text, counter bigint, exec_ms numeric)
), deltas AS (
 SELECT key, e.counter - s.counter AS delta, e.exec_ms - s.exec_ms AS execution_delta_ms,
        CASE
          WHEN s.key IS NULL THEN 'new'
          WHEN e.key IS NULL THEN 'missing'
          WHEN e.counter < s.counter OR e.exec_ms < s.exec_ms THEN 'counter decreased'
          ELSE 'comparable'
        END AS status
 FROM start_counts s FULL JOIN end_counts e USING (key)
)
SELECT key, status,
       CASE WHEN status = 'comparable' THEN delta END AS counter_delta,
       CASE WHEN status = 'comparable' AND ended_at > started_at
         THEN round(delta / extract(epoch FROM ended_at - started_at), 3) END AS per_second,
       CASE WHEN status = 'comparable' AND delta > 0
         THEN round(execution_delta_ms / delta, 3) END AS mean_execution_ms_per_call
FROM deltas CROSS JOIN input
ORDER BY per_second DESC NULLS LAST, key;
