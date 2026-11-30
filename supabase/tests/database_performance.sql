-- Run with psql -X -v ON_ERROR_STOP=1 against a disposable migration database.
BEGIN;
INSERT INTO auth.users(id, email) VALUES
 ('00000000-0000-4000-8000-000000000101', 'perf@example.invalid'),
 ('00000000-0000-4000-8000-000000000102', 'other@example.invalid');
INSERT INTO public.profiles(id, display_name, email, role, status, permission_overrides) VALUES
 ('00000000-0000-4000-8000-000000000101', 'Test viewer', 'perf@example.invalid', 'general', 'active', '{"social.publish":true,"email.edit":false}'),
 ('00000000-0000-4000-8000-000000000102', 'Other viewer', 'other@example.invalid', 'general', 'active', '{}');
INSERT INTO public.events(id,title,publication_status) VALUES (101,'Test event','published'), (102,'Other event','draft');
INSERT INTO public.event_registrations(event_id,form_data)
 SELECT 101, jsonb_build_object('A', n, CASE WHEN n%2=0 THEN 'B' ELSE 'C' END, n)
 FROM generate_series(1,100) n;
ANALYZE public.event_registrations;
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.sub = '00000000-0000-4000-8000-000000000101';
SET LOCAL request.jwt.claim.role = 'authenticated';

DO $$
DECLARE result jsonb;
BEGIN
 result := public.get_my_access();
 IF (SELECT count(*) FROM jsonb_each(result->'permissions')) <> 21
    OR result->'permissions'->>'email.edit' IS DISTINCT FROM 'false'
    OR result->'permissions'->>'email.view' IS DISTINCT FROM 'true'
    OR NOT public.has_perm('social','send')
    OR NOT public.has_perm('social','schedule')
    OR NOT public.has_perm('social','review')
    OR NOT public.has_perm('social','override')
    OR has_function_privilege(current_user,'public.has_permission_for_user(uuid,text,text)','EXECUTE')
    OR (SELECT count(*) FROM public.profiles) <> 1 THEN
   RAISE EXCEPTION 'General access, overrides, aliases or cross-user restriction changed';
 END IF;
END $$;

DO $$
DECLARE result record;
BEGIN
 SELECT * INTO STRICT result FROM public.event_registration_table(102);
 IF result.total <> 0 OR result.column_total <> 0 OR result.registrations <> '[]' OR result.columns <> '[]' THEN
   RAISE EXCEPTION 'Empty or isolated dataset changed';
 END IF;
 SELECT * INTO STRICT result FROM public.event_registration_table(101,2,3,2,1);
 IF result.total <> 100 OR result.column_total <> 3 OR result.columns <> '["B"]'
    OR result.registrations->0->>'A' IS DISTINCT FROM '4' THEN
   RAISE EXCEPTION 'Registration pagination changed';
 END IF;
END $$;
RESET ROLE;
INSERT INTO public.event_registrations(event_id,form_data) VALUES (101, '{"A":101,"New field":true}');
SET LOCAL ROLE authenticated;
DO $$
BEGIN
 IF (SELECT total FROM public.event_registration_table(101,1,25,1,10,'old-bookmark')) <> 101 THEN
   RAISE EXCEPTION 'A legacy snapshot argument prevented the new submission from appearing';
 END IF;
END $$;
RESET ROLE;
DELETE FROM public.event_registrations WHERE event_id=101 AND form_data ? 'New field';
SET LOCAL ROLE authenticated;

EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM public.event_registrations WHERE event_id=101;
RESET ROLE;

SET LOCAL ROLE anon;
DO $$
BEGIN
 IF (SELECT count(*) FROM public.events WHERE id IN (101,102)) <> 1
    OR has_table_privilege(current_user,'public.event_registrations','SELECT')
    OR has_function_privilege(current_user,'public.get_my_access()','EXECUTE') THEN
   RAISE EXCEPTION 'Anonymous privileges changed';
 END IF;
END $$;
RESET ROLE;

SET LOCAL ROLE service_role;
SET LOCAL request.jwt.claim.role = 'service_role';
DO $$
BEGIN
 IF NOT public.has_permission_for_user('00000000-0000-4000-8000-000000000101','social','publish') THEN
   RAISE EXCEPTION 'Service-role access changed';
 END IF;
END $$;
RESET ROLE;

SET LOCAL request.jwt.claim.sub = '';
UPDATE public.profiles SET role='management', permission_overrides='{}' WHERE id='00000000-0000-4000-8000-000000000101';
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.sub = '00000000-0000-4000-8000-000000000101';
DO $$
BEGIN
 IF NOT public.has_perm('email','approve') OR public.has_perm('users','manage') THEN
   RAISE EXCEPTION 'Management preset changed';
 END IF;
END $$;
RESET ROLE;

SET LOCAL request.jwt.claim.sub = '';
UPDATE public.profiles SET role='board' WHERE id='00000000-0000-4000-8000-000000000102';
UPDATE public.profiles SET role='board', permission_overrides='{"email.view":false}' WHERE id='00000000-0000-4000-8000-000000000101';
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.sub = '00000000-0000-4000-8000-000000000101';
DO $$
BEGIN
 IF NOT public.has_perm('email','view') OR NOT public.has_perm('integrations','manage') THEN
   RAISE EXCEPTION 'Board preset changed';
 END IF;
END $$;
RESET ROLE;

SET LOCAL request.jwt.claim.sub = '';
UPDATE public.profiles SET role='general', status='invited' WHERE id='00000000-0000-4000-8000-000000000101';
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.sub = '00000000-0000-4000-8000-000000000101';
DO $$
BEGIN
 IF public.has_perm('email','view') OR public.get_my_access()->'permissions' <> '{}' THEN
   RAISE EXCEPTION 'Invited user access changed';
 END IF;
END $$;
RESET ROLE;

SET LOCAL request.jwt.claim.sub = '';
UPDATE public.profiles SET status='inactive' WHERE id='00000000-0000-4000-8000-000000000101';
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.sub = '00000000-0000-4000-8000-000000000101';
DO $$
BEGIN
 IF public.has_perm('events','view') OR public.get_my_access()->'permissions' <> '{}'
    OR EXISTS (SELECT 1 FROM public.event_registrations) THEN
   RAISE EXCEPTION 'Revoked access is still usable';
 END IF;
 BEGIN
   PERFORM public.event_registration_table(101);
   RAISE EXCEPTION 'Inactive user could call registration reader';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
END $$;
RESET ROLE;

-- Compare deltas inside the transaction so other sessions cannot skew the result.
CREATE TEMP TABLE access_scan_baseline AS
 SELECT relid, idx_scan FROM pg_stat_xact_user_tables
 WHERE relid IN ('public.profiles'::regclass, 'public.event_registrations'::regclass);
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.sub = '00000000-0000-4000-8000-000000000102';
SET LOCAL enable_seqscan = off;
EXPLAIN (ANALYZE, BUFFERS) SELECT count(public.get_my_access()) FROM generate_series(1,1000);
RESET ROLE;
CREATE TEMP TABLE access_scan_after AS
 SELECT idx_scan FROM pg_stat_xact_user_tables WHERE relid='public.profiles'::regclass;
SET LOCAL ROLE authenticated;
SELECT total FROM public.event_registration_table(101);
RESET ROLE;
DO $$
DECLARE profile_scans bigint; registration_scans bigint;
BEGIN
 SELECT measured.idx_scan - baseline.idx_scan INTO STRICT profile_scans
 FROM access_scan_after measured CROSS JOIN access_scan_baseline baseline
 WHERE baseline.relid='public.profiles'::regclass;
 RAISE NOTICE 'Profile index scans for 1000 access hydrations: %', profile_scans;
 SELECT current.idx_scan - baseline.idx_scan INTO STRICT registration_scans
 FROM pg_stat_xact_user_tables current JOIN access_scan_baseline baseline USING (relid)
 WHERE current.relid='public.event_registrations'::regclass;
 RAISE NOTICE 'Registration index scans for one table page: %', registration_scans;
 IF profile_scans <> 1000 THEN RAISE EXCEPTION 'Expected one indexed profile lookup per hydration'; END IF;
 IF registration_scans <> 3 THEN RAISE EXCEPTION 'Expected three registration scans per table page'; END IF;
END $$;
SET LOCAL ROLE service_role;
SET LOCAL request.jwt.claim.role = 'service_role';
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM public.recover_stuck_social_posts(now() - interval '30 minutes'))
    OR EXISTS (SELECT 1 FROM public.claim_social_posts(20))
    OR EXISTS (SELECT 1 FROM public.claim_social_posts(20)) THEN
   RAISE EXCEPTION 'Expected no social work on an empty disposable queue';
 END IF;
END $$;
RESET ROLE;

INSERT INTO public.whatsapp_accounts(user_id, whatsapp_jid) VALUES
 ('00000000-0000-4000-8000-000000000102', '10000000001@s.whatsapp.net');
INSERT INTO public.social_campaigns(id,name,status,created_by) VALUES
 ('00000000-0000-4000-8000-000000000110','Test campaign','active','00000000-0000-4000-8000-000000000101');
INSERT INTO public.social_posts(id,campaign_id,channel,schedule_platform,status,title,created_by,
  scheduled_date,time_slot,scheduled_at,publication_consented_at,next_attempt_at,last_attempt_at,attempt_count)
SELECT id,'00000000-0000-4000-8000-000000000110','whatsapp','whatsapp',status,'Test post',
  '00000000-0000-4000-8000-000000000101',scheduled_at::date,'morning',scheduled_at,
  now()-interval '1 day',next_attempt,last_attempt,attempts::smallint
FROM (VALUES
 ('00000000-0000-4000-8000-000000000111'::uuid,'scheduled'::public.social_post_status,now()-interval '1 minute',NULL::timestamptz,0,now()-interval '1 hour'),
 ('00000000-0000-4000-8000-000000000112','failed',now()-interval '1 minute',now()-interval '1 hour',3,now()-interval '1 day'),
 ('00000000-0000-4000-8000-000000000113','processing',NULL,now()-interval '1 hour',1,now()-interval '2 days'),
 ('00000000-0000-4000-8000-000000000114','scheduled',now()+interval '1 day',NULL,0,now()+interval '1 day')
) fixture(id,status,next_attempt,last_attempt,attempts,scheduled_at);

SET LOCAL ROLE service_role;
DO $$
DECLARE work record;
BEGIN
 SELECT * INTO STRICT work FROM public.claim_social_posts(20);
 IF work.delivery_id <> '00000000-0000-4000-8000-000000000111' OR work.attempt_number <> 1
    OR EXISTS (SELECT 1 FROM public.claim_social_posts(20)) THEN
   RAISE EXCEPTION 'Duplicate claim, retry exhaustion or future eligibility changed';
 END IF;
 SELECT * INTO STRICT work FROM public.recover_stuck_social_posts(now() - interval '30 minutes');
 IF work.delivery_id <> '00000000-0000-4000-8000-000000000113' OR NOT work.terminal
    OR EXISTS (SELECT 1 FROM public.recover_stuck_social_posts(now() - interval '30 minutes'))
    OR EXISTS (SELECT 1 FROM public.claim_social_posts(20)) THEN
   RAISE EXCEPTION 'Stuck work recovery or repeat-run behavior changed';
 END IF;
END $$;
RESET ROLE;
ROLLBACK;

-- Announcement freshness
BEGIN;
INSERT INTO auth.users(id,email) VALUES ('00000000-0000-4000-8000-000000000356','announcement@example.invalid');
INSERT INTO public.profiles(id,email,display_name,role,status) VALUES
 ('00000000-0000-4000-8000-000000000356','announcement@example.invalid','Test viewer','management','active');
SET LOCAL request.jwt.claim.sub = '00000000-0000-4000-8000-000000000356';
SET LOCAL request.jwt.claim.role = 'authenticated';
SET LOCAL ROLE authenticated;
DO $$
DECLARE baseline text := public.announcement_refresh_token(); inserted text;
BEGIN
 IF baseline IS NULL OR baseline IS DISTINCT FROM public.announcement_refresh_token() THEN
   RAISE EXCEPTION 'Unchanged announcement state must produce the same token';
 END IF;
 INSERT INTO public.announcements(id,title,description,expires_at,display_order)
 VALUES (356,'Test announcement','Test announcement description',now()+interval '1 day',1);
 inserted := public.announcement_refresh_token();
 IF inserted IS NOT DISTINCT FROM baseline THEN RAISE EXCEPTION 'An insert did not change the token'; END IF;
 UPDATE public.announcements SET display_order=2 WHERE id=356;
 IF public.announcement_refresh_token() IS NOT DISTINCT FROM inserted THEN
   RAISE EXCEPTION 'Reordering did not change the token';
 END IF;
END $$;
SET LOCAL request.jwt.claim.sub = '';
DO $$
BEGIN
 IF has_function_privilege('anon','public.announcement_refresh_token()','EXECUTE') THEN
   RAISE EXCEPTION 'Anonymous callers can execute the change-token reader';
 END IF;
 BEGIN
   PERFORM public.announcement_refresh_token();
   RAISE EXCEPTION 'A viewer without permission received a token';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
END $$;
ROLLBACK;

-- Event Library cursors
BEGIN;
INSERT INTO auth.users(id,email) VALUES ('00000000-0000-4000-8000-000000000357','library@example.invalid');
INSERT INTO public.profiles(id,email,display_name,role,status) VALUES
 ('00000000-0000-4000-8000-000000000357','library@example.invalid','Test viewer','general','active');
INSERT INTO public.events(id,title,publication_status,created_at)
 SELECT n,'Library fixture','published','2026-01-01T00:00:00Z' FROM generate_series(5001,5080) n;
INSERT INTO public.events(id,title,publication_status,created_at)
 VALUES (5090,'Unrelated event','draft','2026-01-01T00:00:00Z');
INSERT INTO public.event_schedules(event_id,start_at,end_at)
 SELECT n,'2026-07-01T13:00:00Z','2026-07-01T14:00:00Z' FROM generate_series(5001,5080) n;
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.sub = '00000000-0000-4000-8000-000000000357';
SET LOCAL request.jwt.claim.role = 'authenticated';
DO $$
DECLARE first_page record; second_page record;
BEGIN
 SELECT * INTO STRICT first_page FROM public.event_library_date_page('created_at','Library','published');
 IF first_page.total <> 80 OR jsonb_array_length(first_page.events) <> 30
    OR jsonb_array_length(first_page.schedules) <> 30 OR NOT first_page.has_more
    OR first_page.events->0->>'id' <> '5001' THEN
   RAISE EXCEPTION 'First library page must return 30 events and 30 matching schedules in deterministic order';
 END IF;
 SELECT * INTO STRICT second_page FROM public.event_library_date_page('created_at','Library','published',
    5030,'2026-01-01T00:00:00Z',first_page.snapshot);
 IF second_page.snapshot <> first_page.snapshot OR second_page.events->0->>'id' <> '5031' THEN
   RAISE EXCEPTION 'Equal-date cursor skipped or duplicated events';
 END IF;
 IF (SELECT events FROM public.event_library_date_page('created_at','Library','published',5090,'2026-01-01T00:00:00Z',first_page.snapshot)) <> '[]' THEN
   RAISE EXCEPTION 'Cursor used an event outside its filter';
 END IF;
 PERFORM set_config('wmcc_test.library_snapshot',first_page.snapshot,true);
 RAISE NOTICE 'Library fixture transferred % events and % schedules out of % matching events',
   jsonb_array_length(first_page.events),jsonb_array_length(first_page.schedules),first_page.total;
END $$;
RESET ROLE;
UPDATE public.event_schedules SET cancelled=true WHERE event_id=5080;
SET LOCAL ROLE authenticated;
DO $$
DECLARE result record;
BEGIN
 SELECT * INTO STRICT result FROM public.event_library_date_page('created_at','Library','published',
    5030,'2026-01-01T00:00:00Z',current_setting('wmcc_test.library_snapshot'));
 IF result.snapshot = current_setting('wmcc_test.library_snapshot') OR result.events <> '[]' OR result.schedules <> '[]' THEN
   RAISE EXCEPTION 'A schedule change outside the prior page did not invalidate the cursor';
 END IF;
END $$;
ROLLBACK;
