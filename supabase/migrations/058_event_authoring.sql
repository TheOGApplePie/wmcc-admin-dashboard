-- Authoring snapshots keep unfinished schedule inputs out of normalized tables.
BEGIN;
ALTER TABLE public.events ALTER COLUMN navigation_slug DROP NOT NULL;
CREATE TABLE public.event_authoring_drafts (
  event_id bigint PRIMARY KEY REFERENCES public.events(id) ON DELETE CASCADE,
  format_version smallint NOT NULL DEFAULT 1 CHECK (format_version=1),
  schedules jsonb NOT NULL CHECK (jsonb_typeof(schedules)='array' AND jsonb_array_length(schedules)<=20 AND octet_length(schedules::text)<=65536)
);
ALTER TABLE public.event_authoring_drafts ENABLE ROW LEVEL SECURITY;
CREATE POLICY event_authoring_drafts_read ON public.event_authoring_drafts FOR SELECT TO authenticated
  USING (public.has_perm('events','view') OR public.has_perm('events','edit'));
REVOKE ALL ON public.event_authoring_drafts FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.event_authoring_drafts TO authenticated;

CREATE FUNCTION public.save_event_authoring(p_payload jsonb, p_request_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
#variable_conflict use_variable
DECLARE previous event_mutation_requests%ROWTYPE; e events%ROWTYPE; result jsonb;
  event_id bigint; f jsonb; item jsonb; publish boolean; current_version integer;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not authenticated.'; END IF;
  IF has_perm('events','edit') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied: events.edit'; END IF;
  publish := COALESCE((p_payload->>'publish')::boolean,false);
  IF publish AND has_perm('events','publish') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied: events.publish'; END IF;
  IF p_request_id IS NULL THEN RAISE EXCEPTION 'Request ID required.'; END IF;
  IF octet_length(p_payload::text)>131072 THEN RAISE EXCEPTION 'Event authoring data is too large.'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_request_id::text,0));
  SELECT * INTO previous FROM event_mutation_requests WHERE request_id=p_request_id;
  IF FOUND THEN
    IF previous.actor<>auth.uid() OR previous.operation<>'save_authoring' OR previous.payload<>p_payload THEN
      RAISE EXCEPTION 'Request ID already used for different changes.';
    END IF;
    RETURN previous.result;
  END IF;
  IF jsonb_typeof(p_payload->'draft_schedules') IS DISTINCT FROM 'array'
    OR jsonb_array_length(p_payload->'draft_schedules')>20
    OR octet_length((p_payload->'draft_schedules')::text)>65536
    OR jsonb_typeof(p_payload->'schedules') IS DISTINCT FROM 'array'
    OR jsonb_array_length(p_payload->'schedules')>20 THEN RAISE EXCEPTION 'Invalid schedule authoring data.'; END IF;
  IF publish AND (jsonb_array_length(p_payload->'schedules')=0 OR
    jsonb_array_length(p_payload->'schedules')<>jsonb_array_length(p_payload->'draft_schedules')) THEN
    RAISE EXCEPTION 'Complete every schedule before publishing.';
  END IF;
  event_id:=NULLIF(p_payload->>'event_id','')::bigint;
  IF event_id IS NOT NULL THEN
    SELECT * INTO e FROM events WHERE id=event_id FOR UPDATE;
    IF NOT FOUND OR e.publication_status<>'draft' OR e.version IS DISTINCT FROM (p_payload->>'version')::integer
       OR NOT EXISTS (SELECT 1 FROM event_authoring_drafts d WHERE d.event_id=event_id) THEN
      RAISE EXCEPTION 'This draft changed. Reload before saving.';
    END IF;
    IF EXISTS (SELECT 1 FROM event_schedules s WHERE s.event_id=event_id) THEN
      RAISE EXCEPTION 'This event has existing schedules; edit it in the event workspace.';
    END IF;
  END IF;
  f:=p_payload->'fields';
  IF jsonb_typeof(f) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Event details required.'; END IF;
  f:=jsonb_set(f,'{navigation_slug}',COALESCE(to_jsonb(NULLIF(btrim(f->>'navigation_slug'),'')),'null'::jsonb));
  result:=mutate_event('save_event',jsonb_build_object('event_id',event_id,'version',p_payload->'version','fields',f),gen_random_uuid());
  event_id:=(result->>'id')::bigint;
  IF publish THEN
    FOR item IN SELECT value FROM jsonb_array_elements(p_payload->'schedules') LOOP
      PERFORM mutate_schedule_internal(event_id,'save_schedule',jsonb_build_object('event_id',event_id,'fields',item));
    END LOOP;
    UPDATE events SET version=version+1 WHERE id=event_id;
    SELECT version INTO current_version FROM events WHERE id=event_id;
    PERFORM mutate_event('status',jsonb_build_object('event_id',event_id,'version',current_version,'status','published'),gen_random_uuid());
    DELETE FROM event_authoring_drafts d WHERE d.event_id=event_id;
  ELSE
    INSERT INTO event_authoring_drafts(event_id,schedules) VALUES(event_id,p_payload->'draft_schedules')
      ON CONFLICT ON CONSTRAINT event_authoring_drafts_pkey DO UPDATE SET schedules=excluded.schedules;
  END IF;
  SELECT version INTO current_version FROM events WHERE id=event_id;
  result:=jsonb_build_object('id',event_id,'version',current_version);
  INSERT INTO event_mutation_requests VALUES(p_request_id,auth.uid(),'save_authoring',p_payload,result,now());
  INSERT INTO audit_logs(user_id,user_email,entity_type,entity_id,action,detail)
    VALUES(auth.uid(),auth.jwt()->>'email','event',event_id::text,'save_authoring',
      jsonb_build_object('publish',publish,'schedule_count',jsonb_array_length(p_payload->'draft_schedules'))::text);
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.save_event_authoring(jsonb,uuid) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.save_event_authoring(jsonb,uuid) TO authenticated;
COMMIT;
