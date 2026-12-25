-- Run with psql against an empty disposable PostgreSQL database.
\set ON_ERROR_STOP on
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
CREATE TABLE public.events(id bigint PRIMARY KEY, cognito_form_id text, publication_status text);
CREATE FUNCTION public.has_perm(text, text) RETURNS boolean LANGUAGE sql STABLE AS
  $$ SELECT current_setting('fixture.can_view', true) = 'yes' $$;
GRANT SELECT, UPDATE ON public.events TO service_role;
INSERT INTO public.events VALUES (1, 'form-one', 'published'), (2, 'form-two', 'published');

\ir ../../supabase/migrations/039_event_registrations.sql
INSERT INTO public.event_registrations VALUES (1, '[{"legacy":true}]');
\ir ../../supabase/migrations/046_event_registration_table.sql
\ir ../../supabase/migrations/054_registration_read_on_refresh.sql
\ir ../../supabase/migrations/085_event_registration_created_at.sql

SET ROLE service_role;
SELECT public.append_browser_event_registration(1, 'form-one', '{"original":{"value":0},"items":[1,2]}');
RESET ROLE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM event_registrations WHERE form_data = '{"legacy":true}' AND created_at IS NULL)
    OR NOT EXISTS (SELECT 1 FROM event_registrations WHERE form_data = '{"original":{"value":0},"items":[1,2]}' AND created_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Expected legacy JSON and database-generated timestamps';
  END IF;
END $$;
UPDATE event_registrations SET created_at = '2026-12-18 12:00Z' WHERE form_data ? 'items';
INSERT INTO event_registrations(event_id, form_data, created_at)
SELECT 1, '{"other":false,"original.value":3,"empty":{}}', '2026-12-18 13:00Z' FROM generate_series(1,25);
INSERT INTO event_registrations(event_id, form_data, created_at) VALUES
  (2, '{"crossEvent":true}', '2026-12-18 13:00Z'),
  (1, '{"outside":true}', '2026-12-18 14:00Z');

SET ROLE authenticated;
SET fixture.can_view = 'yes';
DO $$
DECLARE first_page record; second_page record; all_rows record;
BEGIN
  SELECT * INTO first_page FROM public.event_registrations_by_date(1,1,'2026-12-18 12:00Z','2026-12-18 13:00Z');
  SELECT * INTO second_page FROM public.event_registrations_by_date(1,2,'2026-12-18 12:00Z','2026-12-18 13:00Z');
  SELECT * INTO all_rows FROM public.event_registrations_by_date(1,1,NULL,NULL);
  IF first_page.total <> 26 OR second_page.total <> 26 OR all_rows.total <> 28
    OR jsonb_array_length(first_page.registrations) <> 25 OR jsonb_array_length(second_page.registrations) <> 1
    OR first_page.columns <> second_page.columns
    OR first_page.columns <> '[["empty"],["items"],["original","value"],["original.value"],["other"]]'::jsonb
    OR second_page.registrations->0->'form_data'->'original'->>'value' <> '0' THEN
    RAISE EXCEPTION 'Unexpected filter, column union, or pagination result';
  END IF;
END $$;
SET fixture.can_view = 'no';
DO $$
BEGIN
  PERFORM * FROM public.event_registrations_by_date(1,1,NULL,NULL);
  RAISE EXCEPTION 'Unauthorized table read succeeded';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;
RESET ROLE;
