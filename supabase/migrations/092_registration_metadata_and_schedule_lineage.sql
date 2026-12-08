BEGIN;

ALTER TABLE public.event_registrations
 ADD COLUMN provider_form_id text,
 ADD COLUMN provider_entry_id text,
 ADD COLUMN provider_created_at timestamptz,
 ADD COLUMN provider_submitted_at timestamptz,
 ADD COLUMN received_at timestamptz;

-- Older rows have no recorded receipt time. Only future inserts get a default.
ALTER TABLE public.event_registrations ALTER COLUMN received_at SET DEFAULT now();

CREATE UNIQUE INDEX event_registration_provider_entry_idx
 ON public.event_registrations(event_id,provider_form_id,provider_entry_id)
 WHERE provider_form_id IS NOT NULL AND provider_entry_id IS NOT NULL;

CREATE INDEX event_registration_signup_time_idx
 ON public.event_registrations(event_id,(COALESCE(provider_submitted_at,received_at)))
 WHERE email_registration_canceled IS DISTINCT FROM true;

CREATE FUNCTION public.append_browser_event_registration_with_metadata(
 p_event_id bigint,p_form_id text,p_entry jsonb,p_entry_id text,p_created_at timestamptz,p_submitted_at timestamptz
) RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 IF p_event_id IS NULL OR p_form_id IS NULL OR jsonb_typeof(p_entry) IS DISTINCT FROM 'object'
    OR (p_entry_id IS NOT NULL AND length(btrim(p_entry_id)) NOT BETWEEN 1 AND 200)
    OR p_created_at>now()+interval '5 minutes' OR p_submitted_at>now()+interval '5 minutes'
    OR p_submitted_at<p_created_at THEN
   RETURN false;
 END IF;
 PERFORM 1 FROM public.events
 WHERE id=p_event_id AND cognito_form_id=p_form_id AND publication_status='published'
 FOR SHARE;
 IF NOT FOUND THEN RETURN false; END IF;
 INSERT INTO public.event_registrations(
   event_id,form_data,provider_form_id,provider_entry_id,provider_created_at,provider_submitted_at
 )
 VALUES(p_event_id,p_entry,p_form_id,btrim(p_entry_id),p_created_at,p_submitted_at)
 ON CONFLICT (event_id,provider_form_id,provider_entry_id)
 WHERE provider_form_id IS NOT NULL AND provider_entry_id IS NOT NULL DO NOTHING;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.append_browser_event_registration_with_metadata(bigint,text,jsonb,text,timestamptz,timestamptz)
 FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.append_browser_event_registration_with_metadata(bigint,text,jsonb,text,timestamptz,timestamptz)
 TO service_role;

CREATE FUNCTION public.event_signups_since(p_event_id bigint,p_since timestamptz,p_through timestamptz)
RETURNS bigint LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $$
BEGIN
 IF NOT public.has_perm('events','view') THEN
   RAISE EXCEPTION 'Permission denied: events.view' USING ERRCODE='42501';
 END IF;
 IF p_since IS NULL OR p_through IS NULL OR p_since>=p_through THEN
   RAISE EXCEPTION 'Invalid registration window.' USING ERRCODE='22023';
 END IF;
 RETURN (SELECT count(*) FROM public.event_registrations r
   WHERE r.event_id=p_event_id AND r.email_registration_canceled IS DISTINCT FROM true
     AND COALESCE(r.provider_submitted_at,r.received_at)>=p_since
     AND COALESCE(r.provider_submitted_at,r.received_at)<p_through);
END $$;
REVOKE ALL ON FUNCTION public.event_signups_since(bigint,timestamptz,timestamptz) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.event_signups_since(bigint,timestamptz,timestamptz) TO authenticated;

-- Single-session moves already have an exact link in event_schedule_exceptions.
-- Retain split boundaries as evidence without guessing occurrence-by-occurrence mappings.
CREATE TABLE public.event_schedule_splits (
 event_id bigint NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
 source_schedule_id uuid NOT NULL,
 replacement_schedule_id uuid PRIMARY KEY,
 split_from date NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK (source_schedule_id<>replacement_schedule_id)
);
CREATE INDEX event_schedule_split_source_idx ON public.event_schedule_splits(event_id,source_schedule_id,split_from);
ALTER TABLE public.event_schedule_splits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.event_schedule_splits FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.event_schedule_splits TO authenticated,service_role;
CREATE POLICY event_schedule_split_read ON public.event_schedule_splits FOR SELECT TO authenticated
 USING ((SELECT public.has_perm('events','view')));

ALTER FUNCTION public.mutate_schedule_internal(bigint,text,jsonb) RENAME TO mutate_schedule_before_split_tracking;
CREATE FUNCTION public.mutate_schedule_internal(p_event_id bigint,p_operation text,p_payload jsonb)
RETURNS uuid LANGUAGE plpgsql SET search_path='' AS $$
DECLARE target uuid;
DECLARE source uuid;
DECLARE boundary date;
BEGIN
 target := public.mutate_schedule_before_split_tracking(p_event_id,p_operation,p_payload);
 IF p_operation='save_schedule' AND p_payload->>'split_from' IS NOT NULL THEN
   source := (p_payload->>'id')::uuid;
   boundary := (p_payload->>'split_from')::date;
   IF source IS NOT NULL AND target IS NOT NULL AND source<>target THEN
     INSERT INTO public.event_schedule_splits(event_id,source_schedule_id,replacement_schedule_id,split_from)
     VALUES(p_event_id,source,target,boundary);
   END IF;
 END IF;
 RETURN target;
END $$;
REVOKE ALL ON FUNCTION public.mutate_schedule_internal(bigint,text,jsonb) FROM PUBLIC,anon,authenticated;

COMMIT;
