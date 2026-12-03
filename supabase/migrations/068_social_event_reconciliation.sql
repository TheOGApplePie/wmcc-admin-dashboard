BEGIN;
ALTER TABLE public.social_campaigns ADD COLUMN schedule_review_pending boolean NOT NULL DEFAULT false;
ALTER TABLE public.social_campaigns ADD COLUMN defaults_review_pending boolean NOT NULL DEFAULT false;
CREATE TABLE public.social_event_schedule_reviews (
 campaign_id uuid NOT NULL REFERENCES public.social_campaigns(id) ON DELETE CASCADE,
 schedule_id uuid NOT NULL, reason text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(campaign_id,schedule_id)
);
ALTER TABLE public.social_event_schedule_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.social_event_schedule_reviews FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.social_event_schedule_reviews TO authenticated;
CREATE POLICY social_schedule_reviews_read ON public.social_event_schedule_reviews FOR SELECT TO authenticated USING(has_perm('social','view'));
CREATE OR REPLACE FUNCTION public.social_schedule_review_pending(p_campaign_id uuid,p_schedule_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT EXISTS(SELECT 1 FROM social_event_schedule_reviews WHERE campaign_id=p_campaign_id AND schedule_id=p_schedule_id)
$$;
REVOKE ALL ON FUNCTION public.social_schedule_review_pending(uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.social_schedule_review_pending(uuid,uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.social_event_snapshot(p_event_id bigint)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=public AS $$
 SELECT jsonb_build_object('event_id',e.id,'title',e.title,'description',e.description,'poster_url',e.poster_url,'poster_alt',e.poster_alt,
   'call_to_action_link',e.call_to_action_link,'call_to_action_caption',e.call_to_action_caption,
   'publication_status',e.publication_status,'version',e.version,
   'schedules',COALESCE((SELECT jsonb_agg((to_jsonb(s)-'recurrence'-'materialized_version') || jsonb_build_object('recurrence_rule',to_jsonb(r)) ORDER BY s.id)
     FROM event_schedules s LEFT JOIN recurrence_rule r ON r.id=s.recurrence_rule_id WHERE s.event_id=e.id),'[]'))
 FROM events e WHERE e.id=p_event_id;
$$;

-- A later end or count leaves every previous occurrence unchanged.
CREATE FUNCTION public.social_rule_is_extension(old_rule jsonb,new_rule jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path=public AS $$
BEGIN
 IF old_rule IS NULL OR old_rule='null'::jsonb THEN RETURN new_rule IS NULL OR new_rule='null'::jsonb; END IF;
 IF new_rule IS NULL OR new_rule='null'::jsonb THEN RETURN false; END IF;
 IF (old_rule-'id'-'until'-'count'-'exdates'-'created_at'-'updated_at') IS DISTINCT FROM (new_rule-'id'-'until'-'count'-'exdates'-'created_at'-'updated_at') THEN RETURN false; END IF;
 IF old_rule->>'until' IS NOT NULL THEN
   RETURN (new_rule->>'until' IS NOT NULL AND (new_rule->>'until')::timestamptz >= (old_rule->>'until')::timestamptz)
     OR (new_rule->>'until' IS NULL AND new_rule->>'count' IS NULL);
 END IF;
 IF old_rule->>'count' IS NOT NULL THEN
   RETURN (new_rule->>'count' IS NOT NULL AND (new_rule->>'count')::integer >= (old_rule->>'count')::integer)
     OR (new_rule->>'until' IS NULL AND new_rule->>'count' IS NULL);
 END IF;
 RETURN new_rule->>'until' IS NULL AND new_rule->>'count' IS NULL;
END $$;

CREATE OR REPLACE FUNCTION public.open_current_social_campaign_review(p_event_id bigint,p_reason text,p_snapshot jsonb DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE c social_campaigns%ROWTYPE; old_snapshot jsonb; fresh jsonb:=COALESCE(p_snapshot,social_event_snapshot(p_event_id));
 old_schedule jsonb; new_schedule jsonb; old_rule jsonb; new_rule jsonb; old_exdates jsonb; new_exdates jsonb;
 source_id uuid; material boolean; date_shortening boolean; content_changed boolean; held integer:=0; changed integer; new_review boolean:=false;
BEGIN
 FOR c IN SELECT * FROM social_campaigns WHERE event_id=p_event_id FOR UPDATE LOOP
   old_snapshot:=c.current_event_snapshot;
   IF old_snapshot IS DISTINCT FROM fresh THEN PERFORM public.invalidate_social_campaign_handoff(c.id,'The linked event changed while the campaign was awaiting approval. Review and resubmit.'); END IF;
   IF jsonb_typeof(old_snapshot->'schedules') IS DISTINCT FROM 'array' OR jsonb_typeof(fresh->'schedules') IS DISTINCT FROM 'array' THEN
     UPDATE social_campaigns SET needs_review=true,review_reason=p_reason,current_event_snapshot=fresh,generated_through=NULL,next_generation_at=now() WHERE id=c.id;
     CONTINUE;
   END IF;
   content_changed:=(old_snapshot - 'version' - 'schedules' - 'publication_status') IS DISTINCT FROM (fresh - 'version' - 'schedules' - 'publication_status');
   IF fresh->>'publication_status'<>'published' THEN
     UPDATE social_posts SET status='draft',planned_at=COALESCE(planned_at,scheduled_at,social_slot_scheduled_at(scheduled_date,time_slot)),scheduled_at=NULL,next_attempt_at=NULL,
       publication_consented_at=NULL,publication_consented_by=NULL,needs_review=true,review_reason='The linked event is unpublished.'
       WHERE campaign_id=c.id AND status IN ('proposed','scheduled','due');
   END IF;
   FOR old_schedule IN SELECT value FROM jsonb_array_elements(old_snapshot->'schedules') LOOP
     source_id:=(old_schedule->>'id')::uuid;
     SELECT value INTO new_schedule FROM jsonb_array_elements(fresh->'schedules') WHERE value->>'id'=source_id::text LIMIT 1;
     old_rule:=old_schedule->'recurrence_rule'; new_rule:=new_schedule->'recurrence_rule';
     IF ROW(old_schedule->>'poster_url',old_schedule->>'poster_alt') IS DISTINCT FROM ROW(new_schedule->>'poster_url',new_schedule->>'poster_alt') THEN content_changed:=true; END IF;
     material:=new_schedule IS NULL OR ROW(old_schedule->>'start_at',old_schedule->>'end_at',old_schedule->>'time_zone',old_schedule->>'cancelled')
       IS DISTINCT FROM ROW(new_schedule->>'start_at',new_schedule->>'end_at',new_schedule->>'time_zone',new_schedule->>'cancelled')
       OR NOT social_rule_is_extension(old_rule,new_rule);
     date_shortening:=new_schedule IS NOT NULL AND old_rule IS NOT NULL AND old_rule<>'null'::jsonb AND new_rule IS NOT NULL AND new_rule<>'null'::jsonb
       AND ROW(old_schedule->>'start_at',old_schedule->>'end_at',old_schedule->>'time_zone',old_schedule->>'cancelled')
         IS NOT DISTINCT FROM ROW(new_schedule->>'start_at',new_schedule->>'end_at',new_schedule->>'time_zone',new_schedule->>'cancelled')
       AND (old_rule-'id'-'until'-'count'-'exdates'-'created_at'-'updated_at') IS NOT DISTINCT FROM (new_rule-'id'-'until'-'count'-'exdates'-'created_at'-'updated_at')
       AND old_rule->>'count' IS NULL AND new_rule->>'count' IS NULL AND new_rule->>'until' IS NOT NULL
       AND (old_rule->>'until' IS NULL OR (new_rule->>'until')::timestamptz<(old_rule->>'until')::timestamptz);
     IF material AND public.apply_social_recurrence_reduction(c.id,old_schedule,new_schedule) THEN
       NULL;
     ELSIF material AND date_shortening THEN
       old_exdates:=CASE WHEN jsonb_typeof(old_rule->'exdates')='array' THEN old_rule->'exdates' ELSE '[]'::jsonb END;
       new_exdates:=CASE WHEN jsonb_typeof(new_rule->'exdates')='array' THEN new_rule->'exdates' ELSE '[]'::jsonb END;
       UPDATE social_posts SET status='draft',planned_at=COALESCE(planned_at,scheduled_at,social_slot_scheduled_at(scheduled_date,time_slot)),scheduled_at=NULL,next_attempt_at=NULL,
         publication_consented_at=NULL,publication_consented_by=NULL,needs_review=true,review_reason='This event occurrence is no longer scheduled.'
       WHERE campaign_id=c.id AND source_schedule_id=source_id AND status IN ('draft','proposed','scheduled','due')
         AND (source_date>((new_rule->>'until')::timestamptz AT TIME ZONE COALESCE(new_schedule->>'time_zone','America/Toronto'))::date
           OR source_date::text IN (SELECT value FROM jsonb_array_elements_text(new_exdates) EXCEPT SELECT value FROM jsonb_array_elements_text(old_exdates)));
       GET DIAGNOSTICS changed=ROW_COUNT; held:=held+changed;
     ELSIF material THEN
       INSERT INTO social_event_schedule_reviews(campaign_id,schedule_id,reason) VALUES(c.id,source_id,'The event schedule changed.')
         ON CONFLICT(campaign_id,schedule_id) DO UPDATE SET reason=EXCLUDED.reason,created_at=now();
       new_review:=true;
       UPDATE social_posts SET status='draft',planned_at=COALESCE(planned_at,scheduled_at,social_slot_scheduled_at(scheduled_date,time_slot)),scheduled_at=NULL,next_attempt_at=NULL,
         publication_consented_at=NULL,publication_consented_by=NULL,needs_review=true,review_reason='The linked event schedule changed.'
       WHERE campaign_id=c.id AND source_schedule_id=source_id AND status IN ('draft','proposed','scheduled','due');
       GET DIAGNOSTICS changed=ROW_COUNT; held:=held+changed;
     ELSE
       old_exdates:=COALESCE(old_rule->'exdates','[]'::jsonb); new_exdates:=COALESCE(new_rule->'exdates','[]'::jsonb);
       IF jsonb_typeof(old_exdates)='array' AND jsonb_typeof(new_exdates)='array' THEN
         UPDATE social_posts SET status='draft',planned_at=COALESCE(planned_at,scheduled_at,social_slot_scheduled_at(scheduled_date,time_slot)),scheduled_at=NULL,next_attempt_at=NULL,
           publication_consented_at=NULL,publication_consented_by=NULL,needs_review=true,review_reason='This event occurrence was cancelled or moved.'
         WHERE campaign_id=c.id AND source_schedule_id=source_id AND status IN ('draft','proposed','scheduled','due')
           AND source_date::text IN (SELECT value FROM jsonb_array_elements_text(new_exdates) EXCEPT SELECT value FROM jsonb_array_elements_text(old_exdates));
         GET DIAGNOSTICS changed=ROW_COUNT; held:=held+changed;
       END IF;
     END IF;
     new_schedule:=NULL;
   END LOOP;
   FOR new_schedule IN SELECT value FROM jsonb_array_elements(fresh->'schedules') LOOP
     source_id:=(new_schedule->>'id')::uuid;
     IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(old_snapshot->'schedules') v WHERE v->>'id'=source_id::text)
       AND EXISTS(SELECT 1 FROM event_schedule_exceptions WHERE replacement_schedule_id=source_id) THEN
       INSERT INTO social_event_schedule_reviews(campaign_id,schedule_id,reason) VALUES(c.id,source_id,'A moved occurrence needs review.') ON CONFLICT(campaign_id,schedule_id) DO NOTHING;
       new_review:=true;
     END IF;
   END LOOP;
   UPDATE social_campaigns SET current_event_snapshot=fresh,schedule_event_snapshot=fresh,
     defaults_review_pending=defaults_review_pending OR content_changed,
     schedule_review_pending=schedule_review_pending OR new_review,
     generated_through=NULL,next_generation_at=now() WHERE id=c.id;
   IF held>0 OR new_review OR content_changed THEN
     PERFORM notify_social_publishers('social_event_review','Linked event changed',
       'Review the affected social posts and campaign defaults.','social_campaign',c.id::text);
   END IF;
   held:=0; new_review:=false;
 END LOOP;
END $$;

CREATE FUNCTION public.resolve_social_schedule_changes(p_campaign_id uuid,p_version integer) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
 IF NOT has_perm('social','publish') THEN RAISE EXCEPTION 'Permission denied: social.publish'; END IF;
 PERFORM id FROM social_campaigns WHERE id=p_campaign_id AND version=p_version FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Campaign changed. Reload before reviewing.'; END IF;
 DELETE FROM social_event_schedule_reviews WHERE campaign_id=p_campaign_id;
 UPDATE social_campaigns SET schedule_review_pending=false,next_generation_at=now() WHERE id=p_campaign_id;
 INSERT INTO audit_logs(user_id,entity_type,entity_id,action,detail) VALUES(auth.uid(),'social_campaign',p_campaign_id::text,'review_schedules','Schedule changes acknowledged; held posts remain unapproved.');
END $$;
REVOKE ALL ON FUNCTION public.resolve_social_schedule_changes(uuid,integer) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.resolve_social_schedule_changes(uuid,integer) TO authenticated;

CREATE FUNCTION public.resolve_social_campaign_defaults(p_actor uuid,p_campaign_id uuid,p_version integer,p_update boolean,p_defaults jsonb,p_event_version integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE c social_campaigns%ROWTYPE;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR has_permission_for_user(p_actor,'social','edit') IS NOT TRUE
   OR has_permission_for_user(p_actor,'social','publish') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied: social.edit and social.publish'; END IF;
 PERFORM id FROM events WHERE id=(SELECT event_id FROM social_campaigns WHERE id=p_campaign_id) FOR SHARE;
 SELECT * INTO c FROM social_campaigns WHERE id=p_campaign_id FOR UPDATE;
 IF c.id IS NULL OR c.version IS DISTINCT FROM p_version OR NOT c.defaults_review_pending THEN RAISE EXCEPTION 'Campaign changed. Reload before reviewing defaults.'; END IF;
 IF p_update AND (c.event_id IS NULL OR NOT EXISTS(SELECT 1 FROM events WHERE id=c.event_id AND version=p_event_version)) THEN RAISE EXCEPTION 'Event changed. Reload before updating defaults.'; END IF;
 UPDATE social_campaigns SET defaults_review_pending=false,platform_defaults=CASE WHEN p_update THEN p_defaults ELSE platform_defaults END WHERE id=c.id;
 IF p_update AND c.status='active' AND c.event_id IS NOT NULL THEN
   INSERT INTO social_generation_policies(campaign_id,event_id,channels,platform_defaults,approved_by)
     VALUES(c.id,c.event_id,c.default_channels,p_defaults,p_actor)
     ON CONFLICT(campaign_id) DO UPDATE SET platform_defaults=EXCLUDED.platform_defaults,channels=EXCLUDED.channels,
       approved_by=EXCLUDED.approved_by,approved_at=now(),revision=social_generation_policies.revision+1,authorized=true;
 END IF;
 INSERT INTO audit_logs(user_id,entity_type,entity_id,action,detail) VALUES(p_actor,'social_campaign',c.id::text,'review_event_defaults',CASE WHEN p_update THEN 'Updated defaults from event' ELSE 'Kept existing defaults' END);
END $$;
REVOKE ALL ON FUNCTION public.resolve_social_campaign_defaults(uuid,uuid,integer,boolean,jsonb,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_social_campaign_defaults(uuid,uuid,integer,boolean,jsonb,integer) TO service_role;

UPDATE public.social_campaigns SET current_event_snapshot=public.social_event_snapshot(event_id),schedule_event_snapshot=public.social_event_snapshot(event_id)
 WHERE event_id IS NOT NULL AND NOT needs_review;
COMMIT;
