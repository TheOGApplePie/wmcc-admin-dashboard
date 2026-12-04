BEGIN;
CREATE FUNCTION public.lookup_social_campaign_plan_request(p_actor uuid,p_request_id uuid,p_campaign jsonb,p_posts jsonb,p_event_version integer,p_schedules jsonb,p_suppressed jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE previous social_campaign_plan_requests%ROWTYPE; state social_campaign_status;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR has_permission_for_user(p_actor,'social','edit') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied.'; END IF;
 SELECT * INTO previous FROM social_campaign_plan_requests WHERE request_id=p_request_id;
 IF NOT FOUND THEN RETURN NULL; END IF;
 IF previous.actor_id IS DISTINCT FROM p_actor OR previous.payload_hash IS DISTINCT FROM md5(jsonb_build_array(p_campaign,p_posts,p_event_version,p_schedules,p_suppressed)::text) THEN
   RAISE EXCEPTION 'Request ID already used for a different campaign.';
 END IF;
 SELECT status INTO state FROM social_campaigns WHERE id=previous.campaign_id;
 RETURN jsonb_build_object('id',previous.campaign_id,'status',state);
END $$;
REVOKE ALL ON FUNCTION public.lookup_social_campaign_plan_request(uuid,uuid,jsonb,jsonb,integer,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.lookup_social_campaign_plan_request(uuid,uuid,jsonb,jsonb,integer,jsonb,jsonb) TO service_role;
CREATE TABLE public.social_post_mutation_requests (
 request_id uuid PRIMARY KEY,actor_id uuid NOT NULL REFERENCES auth.users(id),payload_hash text NOT NULL,
 post_id uuid REFERENCES public.social_posts(id) ON DELETE SET NULL,result jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.social_post_mutation_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.social_post_mutation_requests FROM PUBLIC,anon,authenticated;

CREATE FUNCTION public.save_exact_social_post_idempotent(p_actor uuid,p_email text,p_request_id uuid,p_id uuid,p_version integer,p_post jsonb,p_approve boolean,p_now boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE old_request social_post_mutation_requests%ROWTYPE; payload_hash text; outcome jsonb;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR has_permission_for_user(p_actor,'social','edit') IS NOT TRUE
   OR (p_approve AND has_permission_for_user(p_actor,'social','publish') IS NOT TRUE) THEN RAISE EXCEPTION 'Permission denied.'; END IF;
 IF p_request_id IS NULL OR (p_now AND NOT p_approve) THEN RAISE EXCEPTION 'Invalid request.'; END IF;
 payload_hash:=md5(jsonb_build_array(p_id,p_version,p_post,p_approve,p_now)::text);
 PERFORM pg_advisory_xact_lock(hashtextextended(p_request_id::text,0));
 SELECT * INTO old_request FROM social_post_mutation_requests WHERE request_id=p_request_id;
 IF FOUND THEN
   IF old_request.actor_id IS DISTINCT FROM p_actor OR old_request.payload_hash IS DISTINCT FROM payload_hash THEN RAISE EXCEPTION 'Request ID already used for a different edit.'; END IF;
   IF old_request.post_id IS NULL THEN RAISE EXCEPTION 'The edited post was removed.'; END IF;
   RETURN old_request.result;
 END IF;
 IF p_approve THEN outcome:=approve_exact_social_post(p_actor,p_email,p_id,p_version,p_post,p_now);
 ELSE
   PERFORM update_planned_social_draft(p_actor,p_id,p_version,p_post);
   outcome:=jsonb_build_object('id',p_id,'adjusted',(SELECT planned_at IS DISTINCT FROM (p_post->>'planned_at')::timestamptz FROM social_posts WHERE id=p_id));
 END IF;
 INSERT INTO social_post_mutation_requests(request_id,actor_id,payload_hash,post_id,result) VALUES(p_request_id,p_actor,payload_hash,p_id,outcome);
 RETURN outcome;
END $$;
REVOKE ALL ON FUNCTION public.save_exact_social_post_idempotent(uuid,text,uuid,uuid,integer,jsonb,boolean,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.save_exact_social_post_idempotent(uuid,text,uuid,uuid,integer,jsonb,boolean,boolean) TO service_role;

CREATE TABLE public.social_campaign_approval_requests (
 request_id uuid PRIMARY KEY,actor_id uuid NOT NULL REFERENCES auth.users(id),campaign_id uuid NOT NULL REFERENCES public.social_campaigns(id) ON DELETE CASCADE,
 expected_version integer NOT NULL,payload_hash text NOT NULL,result jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.social_campaign_approval_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.social_campaign_approval_requests FROM PUBLIC,anon,authenticated;
CREATE FUNCTION public.approve_saved_social_campaign_idempotent(p_actor uuid,p_email text,p_request_id uuid,p_campaign_id uuid,p_version integer,p_event_version integer,p_schedules jsonb,p_posts jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE previous social_campaign_approval_requests%ROWTYPE; outcome jsonb; payload_hash text;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR has_permission_for_user(p_actor,'social','edit') IS NOT TRUE OR has_permission_for_user(p_actor,'social','publish') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied.'; END IF;
 IF p_request_id IS NULL THEN RAISE EXCEPTION 'Request ID required.'; END IF;
 payload_hash:=md5(jsonb_build_array(p_campaign_id,p_version,p_event_version,p_schedules,p_posts)::text);
 PERFORM pg_advisory_xact_lock(hashtextextended(p_request_id::text,0));
 SELECT * INTO previous FROM social_campaign_approval_requests WHERE request_id=p_request_id;
 IF FOUND THEN
   IF previous.actor_id IS DISTINCT FROM p_actor OR previous.payload_hash IS DISTINCT FROM payload_hash THEN RAISE EXCEPTION 'Request ID already used for a different approval.'; END IF;
   RETURN previous.result;
 END IF;
 outcome:=approve_existing_social_campaign_plan(p_actor,p_email,p_campaign_id,p_version,p_event_version,p_schedules,p_posts);
 INSERT INTO social_campaign_approval_requests(request_id,actor_id,campaign_id,expected_version,payload_hash,result) VALUES(p_request_id,p_actor,p_campaign_id,p_version,payload_hash,outcome);
 RETURN outcome;
END $$;
REVOKE ALL ON FUNCTION public.approve_saved_social_campaign_idempotent(uuid,text,uuid,uuid,integer,integer,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.approve_saved_social_campaign_idempotent(uuid,text,uuid,uuid,integer,integer,jsonb,jsonb) TO service_role;
COMMIT;
