BEGIN;
CREATE TABLE public.social_campaign_submit_creation_requests (
 request_id uuid PRIMARY KEY, actor_id uuid NOT NULL REFERENCES auth.users(id), result jsonb NOT NULL
);
ALTER TABLE public.social_campaign_submit_creation_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.social_campaign_submit_creation_requests FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.social_campaign_submit_creation_requests TO service_role;
-- Save the complete draft and reserve its proposed times in one transaction.
CREATE FUNCTION public.create_submitted_social_campaign(
 p_actor uuid,p_request_id uuid,p_campaign jsonb,p_posts jsonb,p_event_version integer,p_schedules jsonb,
 p_event_snapshot jsonb,p_derived_ends_at timestamptz,p_suppressed jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE c_id uuid; c social_campaigns%ROWTYPE; outcome jsonb; prior social_campaign_submit_creation_requests%ROWTYPE;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR public.has_permission_for_user(p_actor,'social','edit') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied: social.edit'; END IF;
 IF p_request_id IS NULL THEN RAISE EXCEPTION 'Request ID required.'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_request_id::text,0));
 SELECT * INTO prior FROM social_campaign_submit_creation_requests WHERE request_id=p_request_id;
 IF FOUND THEN
   IF prior.actor_id IS DISTINCT FROM p_actor THEN RAISE EXCEPTION 'Request ID already used.'; END IF;
   IF public.lookup_social_campaign_plan_request(p_actor,p_request_id,p_campaign,p_posts,p_event_version,p_schedules,p_suppressed) IS NULL THEN RAISE EXCEPTION 'The original campaign no longer exists.'; END IF;
   RETURN prior.result;
 END IF;
 c_id:=public.save_new_social_campaign_plan(p_actor,p_request_id,p_campaign,p_posts,p_event_version,p_schedules,p_event_snapshot,p_derived_ends_at,p_suppressed);
 SELECT * INTO c FROM social_campaigns WHERE id=c_id FOR UPDATE;
 IF EXISTS(SELECT 1 FROM social_campaign_approval_handoffs h WHERE h.campaign_id=c_id AND h.status='pending') THEN RAISE EXCEPTION 'This campaign is already awaiting approval.'; END IF;
 IF c.status<>'draft' THEN RAISE EXCEPTION 'This campaign is no longer an editable draft.'; END IF;
 outcome:=public.submit_social_campaign_for_approval(p_actor,c_id,c.version);
 outcome:=jsonb_build_object('id',c_id,'adjusted',COALESCE((outcome->>'adjusted')::integer,0));
 INSERT INTO social_campaign_submit_creation_requests VALUES(p_request_id,p_actor,outcome);
 RETURN outcome;
END $$;
REVOKE ALL ON FUNCTION public.create_submitted_social_campaign(uuid,uuid,jsonb,jsonb,integer,jsonb,jsonb,timestamptz,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_submitted_social_campaign(uuid,uuid,jsonb,jsonb,integer,jsonb,jsonb,timestamptz,jsonb) TO service_role;
COMMIT;
