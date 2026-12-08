\set ON_ERROR_STOP on
\getenv seed_actor_email WMCC_DEV_STAFF_EMAIL

-- psql exposes the connected host and user. The shared pooler identifies
-- the Supabase project using the database username suffix.
SELECT (
  :'HOST' = 'db.ctxugrkzpzyuwfezsmdz.supabase.co'
  OR (:'HOST' LIKE '%.pooler.supabase.com' AND :'USER' LIKE '%.ctxugrkzpzyuwfezsmdz')
) AND current_database()='postgres' AS is_dev \gset
\if :is_dev
\else
  \echo 'Refusing to seed a database other than the WMCC DEV project.'
  SELECT 1/0;
\endif

\if :{?seed_actor_email}
\else
  \echo 'Set WMCC_DEV_STAFF_EMAIL to an existing authorized DEV account.'
  SELECT 1/0;
\endif

BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('wmcc-email-dev-seed',0));
SELECT set_config('wmcc.seed_actor_email',:'seed_actor_email',true);

DO $seed$
DECLARE
 actor uuid;
 event bigint;
 schedule uuid;
 rule bigint;
 campaign uuid;
 newsletter uuid;
 communication uuid;
 revision integer;
 previous_row bigint;
 next_row bigint;
 local_date date := (now() AT TIME ZONE 'America/Toronto')::date;
 first_day date := local_date-13;
 next_day date := local_date+1;
 previous_key text := 'wmcc-dev-history';
 current_key text := 'wmcc-dev-current';
 sender constant text := 'danial.ali@wmcc.ca';
 digest_inbox constant text := 'thedanial.ali@gmail.com';
 fixture_slug constant text := 'wmcc-email-dev-seed-event';
 fixture_form constant text := '0';
BEGIN
 SELECT p.id INTO STRICT actor FROM public.profiles p
 WHERE lower(p.email)=lower(current_setting('wmcc.seed_actor_email')) AND p.status='active';
 IF NOT (public.has_permission_for_user(actor,'events','view') AND
         public.has_permission_for_user(actor,'email','edit') AND
         public.has_permission_for_user(actor,'email','approve')) THEN
   RAISE EXCEPTION 'DEV seed requires an active profile with events.view, email.edit and email.approve.';
 END IF;
 PERFORM set_config('request.jwt.claim.sub',actor::text,true);
 PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',actor,'role','authenticated')::text,true);

 SELECT e.id INTO event FROM public.events e WHERE e.navigation_slug=fixture_slug;
 IF event IS NULL THEN
   INSERT INTO public.events(title,description,location,navigation_slug,cognito_form_id,publication_status,poster_alt,is_recurring)
   VALUES('[DEV] WMCC email smoke test','A synthetic weekly event for testing email preparation and eligibility.',
     'DEV test venue',fixture_slug,fixture_form,'published','',false) RETURNING id INTO event;

   INSERT INTO public.recurrence_rule(frequency,interval,by_weekdays,by_set_position,exdates)
   VALUES('weekly',1,'{}','{}','{}') RETURNING id INTO rule;
   INSERT INTO public.event_schedules(event_id,label,start_at,end_at,time_zone,recurrence_rule_id)
   VALUES(event,'[DEV] Weekly session',(first_day+time '18:00') AT TIME ZONE 'America/Toronto',
     (first_day+time '19:00') AT TIME ZONE 'America/Toronto','America/Toronto',rule)
   RETURNING id INTO schedule;

   INSERT INTO public.event_registrations(event_id,form_data,provider_form_id,provider_entry_id,provider_created_at,provider_submitted_at)
   VALUES(event,jsonb_build_object('Name','DEV historical test registrant'),fixture_form,previous_key,
     (first_day+time '11:00') AT TIME ZONE 'America/Toronto',(first_day+time '12:00') AT TIME ZONE 'America/Toronto')
   RETURNING id INTO previous_row;
   INSERT INTO public.event_registrations(event_id,form_data,provider_form_id,provider_entry_id,provider_created_at,provider_submitted_at)
   VALUES(event,jsonb_build_object('Name','DEV upcoming test registrant'),fixture_form,current_key,
     now()-interval '5 minutes',now()-interval '4 minutes')
   RETURNING id INTO next_row;
   PERFORM public.bind_verified_registration_email(previous_row,previous_key,1,schedule,first_day,digest_inbox,false);
   PERFORM public.bind_verified_registration_email(next_row,current_key,1,schedule,next_day,sender,false);
   INSERT INTO public.event_registrations(event_id,form_data,provider_form_id,provider_entry_id,provider_created_at,provider_submitted_at)
   VALUES(event,jsonb_build_object('Name','DEV repeat test registrant'),fixture_form,'wmcc-dev-repeat',
     (first_day+time '11:30') AT TIME ZONE 'America/Toronto',(first_day+time '12:30') AT TIME ZONE 'America/Toronto')
   RETURNING id INTO previous_row;
   PERFORM public.bind_verified_registration_email(previous_row,'wmcc-dev-repeat',1,schedule,first_day,sender,false);

   campaign := public.create_event_email_campaign(event);
   SELECT m.id INTO STRICT communication FROM public.email_communications m
    WHERE m.campaign_id=campaign AND m.milestone_code='confirmation';
   PERFORM public.save_event_email_milestone(communication,1,'Registration confirmation',
     '[DEV] Registration confirmation','',sender,'Synthetic DEV participants','registration',NULL,
     'This is a DEV registration confirmation fixture.',true,NULL,true);

   communication := public.create_email_recurring_invitation(campaign);
   PERFORM public.save_event_email_milestone(communication,1,'Recurring invitation','[DEV] Recurring invitation','',
     sender,'Synthetic DEV participants','relative_to_event',-1,'This is a DEV invitation fixture.',true,'10:00',true);

   PERFORM public.record_email_consent(digest_inbox,'event_invitations',event,true,'WMCC-approved DEV send test');
   PERFORM public.record_email_consent(sender,'event_invitations',event,true,'WMCC-approved DEV exclusion test');
   PERFORM public.record_email_consent(digest_inbox,'digest',NULL,true,'WMCC-approved DEV send test');
 ELSE
   RAISE NOTICE 'Existing event seed retained. Dates and permissions were not reset.';
 END IF;

 IF NOT EXISTS (SELECT 1 FROM public.email_campaigns c WHERE c.is_digest) THEN
   newsletter := public.create_email_digest();
   SELECT m.id,m.revision INTO STRICT communication,revision FROM public.email_communications m
     WHERE m.campaign_id=newsletter;
   PERFORM public.save_and_approve_email_communication(communication,revision,'Monthly newsletter',
     '[DEV] WMCC Digest','',sender,'Approved DEV test inbox','manual',NULL,'This is a DEV Digest fixture.');
   PERFORM public.configure_email_digest(newsletter,extract(day from local_date)::smallint,'10:00',false);
 END IF;
 RAISE NOTICE 'DEV seed complete. No delivery settings were enabled.';
END
$seed$;

COMMIT;

SELECT e.id AS event_id,c.id AS event_campaign_id,d.id AS digest_campaign_id
FROM public.events e
LEFT JOIN public.email_campaigns c ON c.event_id=e.id
LEFT JOIN public.email_campaigns d ON d.is_digest
WHERE e.navigation_slug='wmcc-email-dev-seed-event';
