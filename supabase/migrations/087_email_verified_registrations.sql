BEGIN;

-- Browser ingestion keeps these fields null. Only the trusted writer can
-- bind an accepted registration to a contact and the existing event occurrence key.
ALTER TABLE public.event_registrations
 ADD COLUMN email_contact_id uuid REFERENCES public.email_contacts(id),
 ADD COLUMN email_occurrence_schedule_id uuid,
 ADD COLUMN email_occurrence_date date,
 ADD COLUMN email_source_key text,
 ADD COLUMN email_source_version bigint,
 ADD COLUMN email_registration_canceled boolean,
 ADD CONSTRAINT email_verified_registration_fields CHECK (
   num_nonnulls(email_contact_id,email_occurrence_schedule_id,email_occurrence_date,email_source_key,
                email_source_version,email_registration_canceled) IN (0,6)
 );
CREATE UNIQUE INDEX email_verified_registration_source_idx ON public.event_registrations(event_id,email_source_key)
 WHERE email_source_key IS NOT NULL;
CREATE INDEX email_verified_registration_audience_idx
 ON public.event_registrations(event_id,email_contact_id,email_occurrence_schedule_id,email_occurrence_date)
 WHERE email_registration_canceled=false;

CREATE FUNCTION public.bind_verified_registration_email(
 p_registration_id bigint,p_source_key text,p_source_version bigint,p_schedule_id uuid,
 p_occurrence_date date,p_email text,p_canceled boolean
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE registration public.event_registrations%ROWTYPE;
DECLARE contact uuid;
BEGIN
 IF p_source_key IS NULL OR length(btrim(p_source_key)) NOT BETWEEN 1 AND 200
   OR p_source_version IS NULL OR p_source_version<1 OR p_schedule_id IS NULL
   OR p_occurrence_date IS NULL OR p_canceled IS NULL THEN
   RAISE EXCEPTION 'Invalid verification record.' USING ERRCODE='22023';
 END IF;
 SELECT * INTO registration FROM public.event_registrations WHERE id=p_registration_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Registration unavailable.' USING ERRCODE='P0002'; END IF;
 IF registration.email_source_key IS NOT NULL AND registration.email_source_key<>btrim(p_source_key) THEN
   RAISE EXCEPTION 'Registration source identity cannot change.' USING ERRCODE='22023';
 END IF;
 IF registration.email_source_version>=p_source_version THEN RETURN false; END IF;
 IF p_canceled AND registration.email_source_key IS NOT NULL THEN
   UPDATE public.event_registrations
   SET email_source_version=p_source_version,email_registration_canceled=true
   WHERE id=p_registration_id;
   RETURN true;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM public.event_schedules WHERE id=p_schedule_id AND event_id=registration.event_id)
   AND NOT (p_canceled AND registration.email_occurrence_schedule_id IS NOT DISTINCT FROM p_schedule_id) THEN
   RAISE EXCEPTION 'Schedule does not belong to the event.' USING ERRCODE='22023';
 END IF;

 INSERT INTO public.email_contacts AS c(email) VALUES(lower(btrim(p_email)))
 ON CONFLICT (email) DO UPDATE SET email=EXCLUDED.email
 RETURNING c.id INTO contact;
 UPDATE public.event_registrations
 SET email_contact_id=contact,email_occurrence_schedule_id=p_schedule_id,email_occurrence_date=p_occurrence_date,
     email_source_key=btrim(p_source_key),email_source_version=p_source_version,email_registration_canceled=p_canceled
 WHERE id=p_registration_id;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.bind_verified_registration_email(bigint,text,bigint,uuid,date,text,boolean)
 FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.bind_verified_registration_email(bigint,text,bigint,uuid,date,text,boolean) TO service_role;

CREATE FUNCTION public.email_invitation_audience(
 p_event_id bigint,p_schedule_id uuid,p_occurrence_date date,p_after uuid,p_limit integer
) RETURNS TABLE(id uuid,email text,provider_subscriber_id text)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
 SELECT c.id,c.email,c.provider_subscriber_id
 FROM public.email_contacts c
 JOIN LATERAL (
   SELECT h.allowed FROM public.email_consent_history h
   WHERE h.contact_id=c.id AND h.scope='event_invitations' AND h.event_id=p_event_id
   ORDER BY h.id DESC LIMIT 1
 ) scoped ON scoped.allowed
 LEFT JOIN LATERAL (
   SELECT h.allowed FROM public.email_consent_history h
   WHERE h.contact_id=c.id AND h.scope='all_promotions' AND h.event_id IS NULL
   ORDER BY h.id DESC LIMIT 1
 ) global_preference ON true
 WHERE p_schedule_id IS NOT NULL AND p_occurrence_date IS NOT NULL
   AND (p_after IS NULL OR c.id>p_after)
   AND (c.provider_status IS NULL OR c.provider_status='active')
   AND global_preference.allowed IS DISTINCT FROM false
   AND EXISTS (
     SELECT 1 FROM public.event_registrations r
     WHERE r.event_id=p_event_id AND r.email_contact_id=c.id AND r.email_registration_canceled=false
       AND r.email_occurrence_date<p_occurrence_date
   )
   AND NOT EXISTS (
     SELECT 1 FROM public.event_registrations r
     WHERE r.event_id=p_event_id AND r.email_contact_id=c.id AND r.email_registration_canceled=false
       AND r.email_occurrence_schedule_id=p_schedule_id AND r.email_occurrence_date=p_occurrence_date
   )
 ORDER BY c.id
 LIMIT greatest(0,least(p_limit,500));
$$;
REVOKE ALL ON FUNCTION public.email_invitation_audience(bigint,uuid,date,uuid,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.email_invitation_audience(bigint,uuid,date,uuid,integer) TO service_role;

COMMIT;
