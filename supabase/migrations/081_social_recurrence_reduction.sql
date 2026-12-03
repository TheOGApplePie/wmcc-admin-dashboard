BEGIN;
-- Transaction-scoped context is populated only by the trusted server bridge.
CREATE TABLE public.social_recurrence_reduction_context (
 backend_pid integer NOT NULL, transaction_id bigint NOT NULL, request_id uuid NOT NULL,
 actor_id uuid NOT NULL, event_id bigint NOT NULL, schedule_id uuid NOT NULL,
 cutoff date NOT NULL, choice text NOT NULL CHECK(choice IN ('delete','draft')), applied boolean NOT NULL DEFAULT false,
 PRIMARY KEY(backend_pid,transaction_id)
);
ALTER TABLE public.social_recurrence_reduction_context ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.social_recurrence_reduction_context FROM PUBLIC,anon,authenticated;
CREATE TABLE public.social_recurrence_reduction_requests (
 request_id uuid PRIMARY KEY,actor_id uuid NOT NULL REFERENCES auth.users(id),payload_hash text NOT NULL
);
ALTER TABLE public.social_recurrence_reduction_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.social_recurrence_reduction_requests FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.apply_social_recurrence_reduction(p_campaign_id uuid,p_old jsonb,p_new jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE ctx social_recurrence_reduction_context%ROWTYPE; old_rule jsonb:=p_old->'recurrence_rule'; new_rule jsonb:=p_new->'recurrence_rule';
BEGIN
 SELECT * INTO ctx FROM social_recurrence_reduction_context WHERE backend_pid=pg_backend_pid() AND transaction_id=txid_current()
   AND schedule_id=(p_old->>'id')::uuid AND actor_id=auth.uid();
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM social_campaigns WHERE id=p_campaign_id AND event_id=ctx.event_id) THEN RETURN false; END IF;
 IF p_new IS NULL OR old_rule->>'count' IS NULL OR new_rule->>'count' IS NULL
   OR (new_rule->>'count')::integer >= (old_rule->>'count')::integer
   OR ROW(p_old->>'start_at',p_old->>'end_at',p_old->>'time_zone',p_old->>'cancelled') IS DISTINCT FROM ROW(p_new->>'start_at',p_new->>'end_at',p_new->>'time_zone',p_new->>'cancelled')
   OR (old_rule-'id'-'count'-'created_at'-'updated_at') IS DISTINCT FROM (new_rule-'id'-'count'-'created_at'-'updated_at') THEN
   RAISE EXCEPTION 'The recurrence changed. Reload and review the affected posts again.';
 END IF;
 IF ctx.choice='delete' THEN
   DELETE FROM social_posts WHERE campaign_id=p_campaign_id AND source_schedule_id=ctx.schedule_id AND source_date>ctx.cutoff
     AND status IN ('draft','proposed','scheduled','due');
 ELSE
   UPDATE social_posts SET status='draft',planned_at=COALESCE(planned_at,scheduled_at,social_slot_scheduled_at(scheduled_date,time_slot)),scheduled_at=NULL,next_attempt_at=NULL,
     publication_consented_at=NULL,publication_consented_by=NULL,needs_review=true,review_reason='The event occurrence was removed. Review before scheduling.',
     version=version+1,updated_at=now()
   WHERE campaign_id=p_campaign_id AND source_schedule_id=ctx.schedule_id AND source_date>ctx.cutoff AND status IN ('draft','proposed','scheduled','due');
 END IF;
 INSERT INTO audit_logs(user_id,entity_type,entity_id,action,detail) VALUES(ctx.actor_id,'social_campaign',p_campaign_id::text,'recurrence_reduction',ctx.choice||' affected posts after '||ctx.cutoff::text);
 UPDATE social_recurrence_reduction_context SET applied=true WHERE backend_pid=pg_backend_pid() AND transaction_id=txid_current();
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.apply_social_recurrence_reduction(uuid,jsonb,jsonb) FROM PUBLIC,anon,authenticated;

CREATE FUNCTION public.event_server_recurrence_reduction(p_actor uuid,p_email text,p_payload jsonb,p_request_id uuid,p_cutoff date,p_choice text,p_expected integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE result jsonb; actual integer; already_recorded boolean; prior social_recurrence_reduction_requests%ROWTYPE; expected_hash text;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR public.has_permission_for_user(p_actor,'events','edit') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied: events.edit'; END IF;
 IF p_request_id IS NULL OR p_cutoff IS NULL OR p_choice NOT IN ('delete','draft') OR p_expected IS NULL OR p_expected<0 OR p_payload->>'id' IS NULL OR p_payload->>'event_id' IS NULL THEN RAISE EXCEPTION 'Invalid recurrence reduction.'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p_request_id::text,0));
 expected_hash:=md5(jsonb_build_array(p_payload,p_cutoff,p_choice,p_expected)::text);
 SELECT * INTO prior FROM social_recurrence_reduction_requests WHERE request_id=p_request_id;
 IF FOUND AND (prior.actor_id IS DISTINCT FROM p_actor OR prior.payload_hash IS DISTINCT FROM expected_hash) THEN RAISE EXCEPTION 'Request ID already used for a different schedule change.'; END IF;
 SELECT EXISTS(SELECT 1 FROM event_mutation_requests WHERE request_id=p_request_id) INTO already_recorded;
 IF already_recorded AND prior.request_id IS NULL THEN RAISE EXCEPTION 'Request ID already used for a different event change.'; END IF;
 -- Same order as the event mutation: event, then linked campaigns, then posts.
 PERFORM id FROM events WHERE id=(p_payload->>'event_id')::bigint FOR UPDATE;
 PERFORM id FROM event_schedules WHERE id=(p_payload->>'id')::uuid AND event_id=(p_payload->>'event_id')::bigint FOR UPDATE;
 IF EXISTS(SELECT 1 FROM event_schedule_exceptions WHERE source_schedule_id=(p_payload->>'id')::uuid AND excluded_date>p_cutoff AND replacement_schedule_id IS NOT NULL) AND NOT already_recorded THEN
   RAISE EXCEPTION 'Restore or remove moved occurrences after the new end before reducing this count.';
 END IF;
 PERFORM id FROM social_campaigns WHERE event_id=(p_payload->>'event_id')::bigint ORDER BY id FOR UPDATE;
 PERFORM p.id FROM social_posts p JOIN social_campaigns c ON c.id=p.campaign_id
 WHERE c.event_id=(p_payload->>'event_id')::bigint AND p.source_schedule_id=(p_payload->>'id')::uuid AND p.source_date>p_cutoff
   AND p.status IN ('draft','proposed','scheduled','due') ORDER BY p.id FOR UPDATE OF p;
 SELECT count(*) INTO actual FROM social_posts p JOIN social_campaigns c ON c.id=p.campaign_id
 WHERE c.event_id=(p_payload->>'event_id')::bigint AND p.source_schedule_id=(p_payload->>'id')::uuid AND p.source_date>p_cutoff
   AND p.status IN ('draft','proposed','scheduled','due');
 IF actual<>p_expected AND NOT already_recorded THEN RAISE EXCEPTION 'Affected posts changed. Review the schedule again.'; END IF;
 IF actual>0 AND NOT already_recorded AND public.has_permission_for_user(p_actor,'social',CASE WHEN p_choice='delete' THEN 'delete' ELSE 'edit' END) IS NOT TRUE THEN
   RAISE EXCEPTION 'Permission denied: social.%', CASE WHEN p_choice='delete' THEN 'delete' ELSE 'edit' END;
 END IF;
 INSERT INTO social_recurrence_reduction_context(backend_pid,transaction_id,request_id,actor_id,event_id,schedule_id,cutoff,choice) VALUES(pg_backend_pid(),txid_current(),p_request_id,p_actor,(p_payload->>'event_id')::bigint,(p_payload->>'id')::uuid,p_cutoff,p_choice);
 result:=public.event_server_mutation(p_actor,p_email,'save_schedule',p_payload,p_request_id);
 IF EXISTS(SELECT 1 FROM social_campaigns WHERE event_id=(p_payload->>'event_id')::bigint)
   AND NOT EXISTS(SELECT 1 FROM social_recurrence_reduction_context WHERE backend_pid=pg_backend_pid() AND transaction_id=txid_current() AND applied)
   AND NOT already_recorded THEN
   RAISE EXCEPTION 'The linked campaign could not be reconciled. Reload and review the schedule.';
 END IF;
 INSERT INTO social_recurrence_reduction_requests(request_id,actor_id,payload_hash) VALUES(p_request_id,p_actor,expected_hash) ON CONFLICT(request_id) DO NOTHING;
 DELETE FROM social_recurrence_reduction_context WHERE backend_pid=pg_backend_pid() AND transaction_id=txid_current();
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.event_server_recurrence_reduction(uuid,text,jsonb,uuid,date,text,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.event_server_recurrence_reduction(uuid,text,jsonb,uuid,date,text,integer) TO service_role;
COMMIT;
