-- Run against an empty disposable PostgreSQL database.
\set ON_ERROR_STOP on
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
 SELECT current_setting('fixture.user_id', true)::uuid
$$;
CREATE TYPE member_role AS ENUM ('board','management','general');
CREATE TYPE member_status AS ENUM ('active','inactive');
CREATE TABLE profiles (
 id uuid PRIMARY KEY, role member_role, status member_status, display_name text,
 permission_overrides jsonb NOT NULL DEFAULT '{}'
);
INSERT INTO profiles(id,role,status) VALUES
 ('00000000-0000-0000-0000-000000000001','board','active'),
 ('00000000-0000-0000-0000-000000000002','general','active');

\ir ../../supabase/migrations/053_email_workspace.sql
\ir ../../supabase/migrations/085_email_approved_revisions.sql

SET fixture.user_id='00000000-0000-0000-0000-000000000001';
SET ROLE authenticated;
SELECT public.create_email_template('Confirmation template','Approved body') AS template_id \gset
SELECT set_config('fixture.template_id', :'template_id', false);
SELECT public.create_email_campaign('Event') AS campaign_id \gset
SELECT public.create_email_communication(:'campaign_id','Confirmation') AS communication_id \gset
SELECT set_config('fixture.communication_id', :'communication_id', false);
SELECT public.save_and_approve_email_communication(:'communication_id',1,'Confirmation','Approved','','test@example.com','Registrants','registration',NULL,'Approved body') AS revision \gset
SELECT public.save_email_communication(:'communication_id',:'revision','Confirmation','Draft','','test@example.com','Registrants','registration',NULL,'Draft body') AS draft_revision \gset

SELECT public.save_email_template(:'template_id',1,'Confirmation template','New template body');

DO $$
DECLARE communication_id uuid := current_setting('fixture.communication_id');
BEGIN
 BEGIN
   PERFORM public.save_email_template(current_setting('fixture.template_id')::uuid,1,'Stale template','Old body');
   RAISE EXCEPTION 'Stale template save should fail';
 EXCEPTION WHEN serialization_failure THEN NULL;
 END;
 IF (SELECT body FROM public.email_templates WHERE id=current_setting('fixture.template_id')::uuid) IS DISTINCT FROM 'New template body' THEN
   RAISE EXCEPTION 'The latest template edit was lost';
 END IF;
 IF has_function_privilege('public.email_approved_communication(uuid)','EXECUTE') THEN
   RAISE EXCEPTION 'Authenticated staff can call the provider lookup';
 END IF;
 BEGIN
   PERFORM public.save_and_approve_email_communication(communication_id,1,'Confirmation','Stale','','test@example.com','Registrants','registration',NULL,'Stale body');
   RAISE EXCEPTION 'Stale save should fail';
 EXCEPTION WHEN serialization_failure THEN NULL;
 END;
 BEGIN
   PERFORM public.save_and_approve_email_communication(
     communication_id,(SELECT revision FROM public.email_communications WHERE id=communication_id),
     'Confirmation','','','test@example.com','Registrants','registration',NULL,'Invalid body'
   );
   RAISE EXCEPTION 'Invalid approval should fail';
 EXCEPTION WHEN invalid_parameter_value THEN NULL;
 END;
 IF (SELECT subject FROM public.email_communications WHERE id=communication_id) IS DISTINCT FROM 'Draft' THEN
   RAISE EXCEPTION 'Failed approval changed the draft';
 END IF;
END $$;

SET fixture.user_id='00000000-0000-0000-0000-000000000002';
DO $$
BEGIN
 BEGIN
   PERFORM public.save_and_approve_email_communication(current_setting('fixture.communication_id')::uuid,1,'Confirmation','Denied','','test@example.com','Registrants','registration',NULL,'Denied body');
   RAISE EXCEPTION 'Editor approved without permission';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
END $$;

RESET ROLE;
SET ROLE service_role;
DO $$
BEGIN
 IF public.email_approved_communication(current_setting('fixture.communication_id')::uuid)->>'body' IS DISTINCT FROM 'Approved body' THEN
   RAISE EXCEPTION 'The previous approved configuration was lost';
 END IF;
END $$;
RESET ROLE;

-- Event relations used by the campaign migration.
CREATE TABLE public.events (id bigint PRIMARY KEY, title text NOT NULL);
CREATE TABLE public.recurrence_rule (id bigint PRIMARY KEY, frequency text NOT NULL);
CREATE TABLE public.event_schedules (
 event_id bigint REFERENCES public.events(id), recurrence_rule_id bigint REFERENCES public.recurrence_rule(id),
 cancelled boolean NOT NULL DEFAULT false
);
INSERT INTO public.events VALUES (1,'One-off'),(2,'Weekly');
INSERT INTO public.recurrence_rule VALUES (1,'weekly');
INSERT INTO public.event_schedules VALUES (2,1,false);
\ir ../../supabase/migrations/086_email_event_campaigns.sql

SET fixture.user_id='00000000-0000-0000-0000-000000000001';
SET ROLE authenticated;
DO $$
DECLARE
 one_off uuid := public.create_event_email_campaign(1);
 weekly uuid := public.create_event_email_campaign(2);
 milestone uuid;
 approved integer;
BEGIN
 IF public.create_event_email_campaign(1) IS DISTINCT FROM one_off THEN
   RAISE EXCEPTION 'Event campaign creation duplicated a campaign';
 END IF;
 IF (SELECT count(*) FROM public.email_communications WHERE campaign_id=one_off) <> 9 OR
    (SELECT count(*) FROM public.email_communications WHERE campaign_id=one_off AND milestone_enabled) <> 5 OR
    (SELECT count(*) FROM public.email_communications WHERE campaign_id=weekly AND milestone_enabled) <> 2 THEN
   RAISE EXCEPTION 'Incorrect seeded milestones';
 END IF;
 SELECT id INTO STRICT milestone FROM public.email_communications WHERE campaign_id=one_off AND milestone_code='reminder_3';
 approved := public.save_event_email_milestone(milestone,1,'Reminder','Reminder','','test@example.com',
   'Registrants','relative_to_event',-2,'Reminder text',true,'10:00',true);
 BEGIN
   PERFORM public.save_event_email_milestone(milestone,approved,'Reminder','','','test@example.com',
     'Registrants','relative_to_event',-2,'Reminder text',false,'11:45',true);
   RAISE EXCEPTION 'Invalid combined approval should fail';
 EXCEPTION WHEN invalid_parameter_value THEN NULL;
 END;
 IF NOT EXISTS (SELECT 1 FROM public.email_communications WHERE id=milestone AND revision=approved
   AND review_state='approved' AND delivery_time='10:00' AND milestone_enabled) THEN
   RAISE EXCEPTION 'Invalid combined approval changed the saved timing';
 END IF;
 PERFORM public.save_event_email_milestone(milestone,approved,'Reminder','Reminder','','test@example.com',
   'Registrants','relative_to_event',-2,'Reminder text',false,'11:15',false);
 IF NOT EXISTS (SELECT 1 FROM public.email_communications WHERE id=milestone AND milestone_code='reminder_3'
   AND review_state='draft' AND offset_days=-2 AND delivery_time='11:15' AND NOT milestone_enabled) THEN
   RAISE EXCEPTION 'Timing edit did not preserve the milestone identity or return to draft';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM public.email_communication_history WHERE communication_id=milestone AND revision=approved
   AND snapshot->>'review_state'='approved' AND snapshot->>'delivery_time'='10:00:00') THEN
   RAISE EXCEPTION 'Timing edit lost the approved schedule';
 END IF;
 BEGIN
   PERFORM public.save_email_communication(milestone,approved+1,'Reminder','Reminder','','test@example.com',
     'Registrants','registration',NULL,'Reminder text');
   RAISE EXCEPTION 'Existing save RPC changed a milestone to the wrong trigger type';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
END $$;
RESET ROLE;

\ir ../../supabase/migrations/087_email_audience_execution.sql
ALTER TABLE public.event_schedules ADD COLUMN id uuid NOT NULL DEFAULT gen_random_uuid();
CREATE TABLE public.event_registrations (
 id bigint PRIMARY KEY,event_id bigint REFERENCES public.events(id),form_data jsonb NOT NULL DEFAULT '{}'
);
GRANT SELECT ON public.event_registrations TO service_role;
INSERT INTO public.event_registrations(id,event_id) VALUES (1,2),(2,2),(3,2);
\ir ../../supabase/migrations/088_email_verified_registrations.sql

SET ROLE authenticated;
SELECT public.record_email_consent(' TEST@example.com ','digest',NULL,true,'Test opt-in');
SELECT public.record_email_consent('test@example.com','event_invitations',2,true,'Event opt-in');
SELECT public.record_email_consent('test@example.com','all_promotions',NULL,false,'Global withdrawal');
RESET ROLE;
SET ROLE service_role;
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM public.email_eligible_contacts('digest',NULL,NULL,25)) THEN
   RAISE EXCEPTION 'Global opt-out was ignored';
 END IF;
END $$;
RESET ROLE;
SET ROLE authenticated;
SELECT public.record_email_consent('test@example.com','all_promotions',NULL,true,'Renewed global consent');
RESET ROLE;
SELECT set_config('fixture.schedule_id',(SELECT id::text FROM public.event_schedules WHERE event_id=2),false);
SET ROLE service_role;
DO $$
DECLARE schedule uuid := current_setting('fixture.schedule_id');
BEGIN
 IF (SELECT count(*) FROM public.email_eligible_contacts('digest',NULL,NULL,25))<>1 THEN
   RAISE EXCEPTION 'Normalized opted-in contact missing or duplicated';
 END IF;
 PERFORM public.bind_verified_registration_email(1,'verified-1',1,schedule,'2026-11-10','test@example.com',false);
 IF (SELECT count(*) FROM public.email_invitation_audience(2,schedule,'2026-12-10',NULL,25))<>1 THEN
   RAISE EXCEPTION 'Eligible historical registrant was missing';
 END IF;
 PERFORM public.bind_verified_registration_email(2,'verified-2',2,schedule,'2026-12-10','test@example.com',false);
 IF EXISTS (SELECT 1 FROM public.email_invitation_audience(2,schedule,'2026-12-10',NULL,25)) THEN
   RAISE EXCEPTION 'Current verified registrant did not suppress invitation';
 END IF;
 IF public.bind_verified_registration_email(2,'verified-2',1,schedule,'2026-12-10','test@example.com',true) THEN
   RAISE EXCEPTION 'Old cancellation overwrote a newer registration';
 END IF;
 PERFORM public.bind_verified_registration_email(2,'verified-2',3,schedule,'2026-12-10','test@example.com',true);
 IF (SELECT count(*) FROM public.email_invitation_audience(2,schedule,'2026-12-10',NULL,25))<>1 THEN
   RAISE EXCEPTION 'Canceled current registration incorrectly blocks invitations';
 END IF;
 PERFORM public.suppress_mailerlite_contact('test@example.com','123','unsubscribed');
 PERFORM public.suppress_mailerlite_contact('test@example.com','123','bounced');
 IF EXISTS (SELECT 1 FROM public.email_eligible_contacts('digest',NULL,NULL,25)) OR
    (SELECT provider_status FROM public.email_contacts WHERE email='test@example.com') IS DISTINCT FROM 'unsubscribed' THEN
   RAISE EXCEPTION 'Provider unsubscribe was ignored or overwritten';
 END IF;
END $$;
RESET ROLE;

\ir ../../supabase/migrations/089_email_digest_editions.sql
SET ROLE authenticated;
SELECT public.create_email_digest() AS digest_id \gset
SELECT set_config('fixture.digest_id', :'digest_id', false);
SELECT id AS digest_comm FROM public.email_communications WHERE campaign_id=:'digest_id' \gset
SELECT set_config('fixture.digest_comm', :'digest_comm', false);
SELECT public.save_and_approve_email_communication(:'digest_comm',1,'Monthly newsletter','Digest','','test@example.com',
 'Digest subscribers','manual',NULL,'Introduction') AS digest_revision \gset
SELECT set_config('fixture.digest_revision', :'digest_revision', false);
SELECT public.configure_email_digest(:'digest_id',31::smallint,'10:00',true);
RESET ROLE;
SET ROLE service_role;
DO $$
DECLARE
 campaign uuid := current_setting('fixture.digest_id');
 communication uuid := current_setting('fixture.digest_comm');
 revision integer := current_setting('fixture.digest_revision');
BEGIN
 IF public.save_prepared_email_digest(campaign,communication,revision,'2026-12',30,'10:00','2026-12-31 15:00Z','Stale') THEN
   RAISE EXCEPTION 'Stale Digest schedule produced an edition';
 END IF;
 IF NOT public.save_prepared_email_digest(campaign,communication,revision,'2026-12',31,'10:00','2026-12-31 15:00Z','Edition') THEN
   RAISE EXCEPTION 'Approved Digest edition was not saved';
 END IF;
 IF public.save_prepared_email_digest(campaign,communication,revision,'2026-12',31,'10:00','2026-12-31 15:00Z','Duplicate') THEN
   RAISE EXCEPTION 'Digest preparation duplicated the edition';
 END IF;
 IF (SELECT rendered_html FROM public.email_executions WHERE campaign_id=campaign AND kind='digest'
   AND execution_key='2026-12') IS DISTINCT FROM 'Edition' THEN
   RAISE EXCEPTION 'Existing edition was overwritten';
 END IF;
END $$;
RESET ROLE;

ALTER TABLE public.events ADD COLUMN cognito_form_id text;
UPDATE public.events SET cognito_form_id='test-form' WHERE id=2;
\ir ../../supabase/migrations/090_email_recurring_invitation.sql
SET ROLE authenticated;
DO $$
DECLARE campaign uuid := public.create_event_email_campaign(2);
DECLARE invitation uuid := public.create_email_recurring_invitation(campaign);
BEGIN
 IF public.create_email_recurring_invitation(campaign) IS DISTINCT FROM invitation THEN
   RAISE EXCEPTION 'Recurring invitation configuration was duplicated';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM public.email_communications WHERE id=invitation
     AND milestone_code='recurring_invitation' AND offset_days=-3 AND NOT milestone_enabled) THEN
   RAISE EXCEPTION 'Incorrect recurring invitation defaults';
 END IF;
END $$;
RESET ROLE;

\ir ../../supabase/migrations/091_email_digest_dispatch.sql

SET ROLE authenticated;
SELECT public.set_digest_delivery(current_setting('fixture.digest_id')::uuid,true);
RESET ROLE;
SET ROLE service_role;
DO $$
DECLARE edition record;
BEGIN
 SELECT * INTO edition FROM public.claim_due_email_digest('2026-12-31 15:01Z');
 IF edition.id IS NULL OR edition.subject IS DISTINCT FROM 'Digest' OR edition.sender IS DISTINCT FROM 'test@example.com'
    OR edition.schedule_day IS DISTINCT FROM 31 OR edition.schedule_time IS DISTINCT FROM time '10:00' THEN
   RAISE EXCEPTION 'Digest claim did not return the approved content and schedule';
 END IF;
 IF EXISTS (SELECT 1 FROM public.claim_due_email_digest('2026-12-31 15:01Z')) THEN
   RAISE EXCEPTION 'Digest was claimed a second time';
 END IF;
END $$;
RESET ROLE;

ALTER TABLE public.events ADD COLUMN version integer NOT NULL DEFAULT 1,
 ADD COLUMN publication_status text NOT NULL DEFAULT 'published', ADD COLUMN navigation_slug text;
UPDATE public.events SET navigation_slug='weekly-event' WHERE id=2;
ALTER TABLE public.event_schedules ADD COLUMN version integer NOT NULL DEFAULT 1;
\ir ../../supabase/migrations/051_registration_availability.sql
\ir ../../supabase/migrations/092_email_invitation_delivery.sql

SET ROLE authenticated;
SELECT public.create_event_email_campaign(2) AS recurring_campaign \gset
SELECT set_config('fixture.recurring_campaign', :'recurring_campaign', false);
SELECT public.create_email_recurring_invitation(:'recurring_campaign') AS invitation_id \gset
SELECT set_config('fixture.invitation_id', :'invitation_id', false);
SELECT public.save_event_email_milestone(:'invitation_id',1,'Recurring invitation','Register for our next event',
 '', 'test@example.com','Historical registrants','relative_to_event',-3,'Join us',true,'10:00',true) AS invitation_revision \gset
SELECT set_config('fixture.invitation_revision', :'invitation_revision', false);
RESET ROLE;
SET ROLE service_role;
SELECT public.bind_verified_registration_email(3,'verified-3',1,current_setting('fixture.schedule_id')::uuid,
 '2026-11-11','test@example.com',true);
RESET ROLE;
SET ROLE authenticated;
SELECT public.set_invitation_delivery(:'recurring_campaign',true);
RESET ROLE;
SET ROLE service_role;
DO $$
DECLARE
 campaign uuid := current_setting('fixture.recurring_campaign');
 communication uuid := current_setting('fixture.invitation_id');
 revision integer := current_setting('fixture.invitation_revision');
 schedule uuid := current_setting('fixture.schedule_id');
 execution record;
BEGIN
 IF (SELECT count(*) FROM public.email_invitation_candidates(NULL,25))<>1 THEN
   RAISE EXCEPTION 'Approved invitation is missing from the active campaign query';
 END IF;
 IF NOT public.save_prepared_email_invitation(campaign,communication,revision,1,schedule,1,'2027-01-10',
   now()+interval '3 days',now()-interval '1 minute','Invitation') THEN
   RAISE EXCEPTION 'An invitation was not prepared';
 END IF;
 SELECT * INTO execution FROM public.claim_due_email_invitation(now());
 IF execution.id IS NULL OR execution.event_id<>2 OR execution.schedule_id IS DISTINCT FROM schedule
    OR execution.subject IS DISTINCT FROM 'Register for our next event' THEN
   RAISE EXCEPTION 'Invitation claim missed the occurrence or approved revision';
 END IF;
 IF public.save_prepared_email_invitation(campaign,communication,revision,1,schedule,1,'2027-01-10',
   now()+interval '4 days',now()-interval '1 minute','Duplicate') THEN
   RAISE EXCEPTION 'A provisioned invitation was overwritten';
 END IF;
 IF EXISTS (SELECT 1 FROM public.claim_due_email_invitation(now())) THEN
   RAISE EXCEPTION 'An invitation for the same occurrence was claimed twice';
 END IF;
 IF NOT public.email_invitation_still_enabled(execution.id) THEN
   RAISE EXCEPTION 'An open occurrence unexpectedly failed its send check';
 END IF;
 PERFORM set_config('fixture.invitation_execution',execution.id::text,false);
END $$;
RESET ROLE;
INSERT INTO public.registration_availability(event_id,closed) VALUES (2,true);
SET ROLE service_role;
DO $$
BEGIN
 IF public.email_invitation_still_enabled(current_setting('fixture.invitation_execution')::uuid) THEN
   RAISE EXCEPTION 'Closed registration allowed handoff';
 END IF;
END $$;
RESET ROLE;

UPDATE public.registration_availability SET closed=false WHERE event_id=2;
UPDATE public.event_schedules SET version=2 WHERE id=current_setting('fixture.schedule_id')::uuid;
SET ROLE service_role;
DO $$
BEGIN
 IF public.email_invitation_still_enabled(current_setting('fixture.invitation_execution')::uuid) THEN
   RAISE EXCEPTION 'A changed schedule allowed handoff of stale content';
 END IF;
END $$;
RESET ROLE;
UPDATE public.event_schedules SET version=1 WHERE id=current_setting('fixture.schedule_id')::uuid;
INSERT INTO public.event_registrations(id,event_id) VALUES (4,2);
SET ROLE service_role;
DO $$
BEGIN
 IF public.email_invitation_still_enabled(current_setting('fixture.invitation_execution')::uuid) THEN
   RAISE EXCEPTION 'Unverified registrations allowed invitation handoff';
 END IF;
END $$;
RESET ROLE;

-- Minimal prerequisite that lets the fixture exercise split tracking without
-- replaying the preexisting event scheduling migration chain.
CREATE FUNCTION public.mutate_schedule_internal(bigint,text,jsonb) RETURNS uuid
LANGUAGE sql AS $$ SELECT ($3->>'fixture_target')::uuid; $$;
REVOKE ALL ON FUNCTION public.mutate_schedule_internal(bigint,text,jsonb) FROM PUBLIC,anon,authenticated;
ALTER TABLE public.event_registrations ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (START WITH 091);
GRANT INSERT ON public.event_registrations TO service_role;
GRANT SELECT,UPDATE ON public.events TO service_role;
GRANT SELECT ON public.event_registrations TO authenticated;
\ir ../../supabase/migrations/093_registration_metadata_and_schedule_lineage.sql

SET ROLE service_role;
DO $$
BEGIN
 IF NOT public.append_browser_event_registration_with_metadata(
   2,'test-form','{"name":"Example"}','entry-23',now()-interval '2 days',now()-interval '2 minutes'
 ) OR NOT public.append_browser_event_registration_with_metadata(
   2,'test-form','{"name":"Replay"}','entry-23',now()-interval '2 days',now()-interval '2 minutes'
 ) THEN
   RAISE EXCEPTION 'Expected the submission and its replay to be accepted';
 END IF;
 IF (SELECT count(*) FROM public.event_registrations WHERE event_id=2 AND provider_entry_id='entry-23')<>1 THEN
   RAISE EXCEPTION 'Submission replay was counted twice';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.event_registrations WHERE provider_entry_id='entry-23'
   AND provider_created_at<provider_submitted_at AND email_source_key IS NULL
   AND form_data='{"name":"Example"}'::jsonb) THEN
   RAISE EXCEPTION 'Metadata was lost, marked verified, or replaced by the replay';
 END IF;
END $$;
RESET ROLE;

SET ROLE authenticated;
DO $$
BEGIN
 IF public.event_signups_since(2,now()-interval '1 hour',now())<>1 THEN
   RAISE EXCEPTION 'Signup window must use submission time and exclude legacy rows without timestamps';
 END IF;
END $$;
RESET ROLE;

DO $$
DECLARE
 source uuid := current_setting('fixture.schedule_id');
 target uuid := gen_random_uuid();
BEGIN
 PERFORM public.mutate_schedule_internal(2,'save_schedule',
   jsonb_build_object('id',source,'split_from','2027-01-10','fixture_target',target));
 IF NOT EXISTS (SELECT 1 FROM public.event_schedule_splits WHERE event_id=2 AND source_schedule_id=source
   AND replacement_schedule_id=target AND split_from='2027-01-10') THEN
   RAISE EXCEPTION 'Split lineage was not recorded';
 END IF;
END $$;
