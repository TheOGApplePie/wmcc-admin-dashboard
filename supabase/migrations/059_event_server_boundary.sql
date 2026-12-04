-- Install before deploying the dashboard. The existing authenticated RPCs remain
-- available until the separately staged lockdown migration is applied.
BEGIN;
ALTER TABLE public.event_authoring_drafts ADD COLUMN fields jsonb
  CHECK (fields IS NULL OR (jsonb_typeof(fields) = 'object' AND octet_length(fields::text) <= 16384));

-- Only server code holding the service key may invoke this bridge. It checks the
-- actor's current database permissions before supplying their identity to the
-- existing audited mutation functions. Claims are scoped to this transaction.
CREATE FUNCTION public.event_server_mutation(p_actor uuid, p_email text, p_operation text, p_payload jsonb, p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE result jsonb; required_permission text; already_recorded boolean;
  old_claims text := current_setting('request.jwt.claims', true);
  old_sub text := current_setting('request.jwt.claim.sub', true);
  old_role text := current_setting('request.jwt.claim.role', true);
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' OR p_actor IS NULL THEN RAISE EXCEPTION 'Service role and actor required.'; END IF;
  IF p_request_id IS NULL THEN RAISE EXCEPTION 'Request ID required.'; END IF;
  IF p_operation NOT IN ('save_authoring','save_event','save_schedule','exception','remove_schedule','status','delete') THEN
    RAISE EXCEPTION 'Unknown event operation.';
  END IF;
  required_permission := CASE WHEN p_operation='status' THEN 'publish' WHEN p_operation='delete' THEN 'delete' ELSE 'edit' END;
  IF public.has_permission_for_user(p_actor,'events',required_permission) IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied: events.%', required_permission; END IF;
  IF ((p_operation='save_authoring' AND COALESCE((p_payload->>'publish')::boolean,false)) OR
      (p_operation='status' AND p_payload->>'status'='published')) AND
      (public.has_permission_for_user(p_actor,'events','publish') IS NOT TRUE OR public.has_permission_for_user(p_actor,'events','edit') IS NOT TRUE) THEN
    RAISE EXCEPTION 'Permission denied: events.edit and events.publish are required.';
  END IF;
  IF p_operation='save_authoring' AND (jsonb_typeof(p_payload->'draft_fields') IS DISTINCT FROM 'object' OR octet_length((p_payload->'draft_fields')::text)>16384) THEN
    RAISE EXCEPTION 'Invalid event authoring data.';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_request_id::text,0));
  SELECT EXISTS(SELECT 1 FROM public.event_mutation_requests WHERE request_id=p_request_id) INTO already_recorded;
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',p_actor::text,'role','authenticated','email',p_email)::text,true);
  PERFORM set_config('request.jwt.claim.sub',p_actor::text,true);
  PERFORM set_config('request.jwt.claim.role','authenticated',true);
  IF p_operation='save_authoring' THEN
    result := public.save_event_authoring(p_payload,p_request_id);
    IF NOT already_recorded AND NOT COALESCE((p_payload->>'publish')::boolean,false) THEN
      UPDATE public.event_authoring_drafts SET fields=p_payload->'draft_fields' WHERE event_id=(result->>'id')::bigint;
    END IF;
  ELSE
    result := public.mutate_event(p_operation,p_payload,p_request_id);
  END IF;
  PERFORM set_config('request.jwt.claims',COALESCE(old_claims,''),true);
  PERFORM set_config('request.jwt.claim.sub',COALESCE(old_sub,''),true);
  PERFORM set_config('request.jwt.claim.role',COALESCE(old_role,''),true);
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.event_server_mutation(uuid,text,text,jsonb,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.event_server_mutation(uuid,text,text,jsonb,uuid) TO service_role;
COMMIT;
