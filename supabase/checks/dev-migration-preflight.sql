\set ON_ERROR_STOP on

SELECT (
  :'HOST' = 'db.ctxugrkzpzyuwfezsmdz.supabase.co'
  OR (:'HOST' LIKE '%.pooler.supabase.com' AND :'USER' LIKE '%.ctxugrkzpzyuwfezsmdz')
) AND current_database()='postgres' AS is_dev \gset
\if :is_dev
\else
  \echo 'Refusing to inspect a database other than WMCC DEV.'
  SELECT 1/0;
\endif

BEGIN READ ONLY;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

SELECT name, to_regclass(name) IS NOT NULL AS present
FROM (VALUES
  ('public.events'),
  ('public.recurrence_rule'),
  ('public.announcements'),
  ('public."community-feedback"'),
  ('public.profiles'),
  ('public.social_campaigns'),
  ('public.event_schedules'),
  ('public.event_registrations'),
  ('public.email_campaigns'),
  ('auth.users'),
  ('storage.buckets')
) AS objects(name)
ORDER BY name;

SELECT name, to_regprocedure(name) IS NOT NULL AS present
FROM (VALUES
  ('public.has_perm(text,text)'),
  ('public.event_registration_table(bigint,integer,integer,integer,integer,text)')
) AS objects(name)
ORDER BY name;

SELECT to_regclass('supabase_migrations.schema_migrations') IS NOT NULL AS has_history \gset
\if :has_history
  SELECT version FROM supabase_migrations.schema_migrations ORDER BY version;
\else
  \echo 'No Supabase migration history table is present.'
\endif
ROLLBACK;
