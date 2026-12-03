BEGIN;
REVOKE INSERT ON public.social_campaigns FROM authenticated;
CREATE TABLE public.social_generation_policy_revisions (
  campaign_id uuid NOT NULL REFERENCES public.social_campaigns(id) ON DELETE CASCADE,
  revision integer NOT NULL, event_id bigint NOT NULL, channels social_post_channel[] NOT NULL,
  platform_defaults jsonb NOT NULL, milestones integer[] NOT NULL,
  approved_by uuid NOT NULL REFERENCES auth.users(id), approved_at timestamptz NOT NULL,
  PRIMARY KEY(campaign_id,revision)
);
ALTER TABLE public.social_generation_policy_revisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.social_generation_policy_revisions FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.social_generation_policy_revisions TO authenticated;
CREATE POLICY social_policy_revisions_read ON public.social_generation_policy_revisions FOR SELECT TO authenticated USING(has_perm('social','view'));
INSERT INTO public.social_generation_policy_revisions
 SELECT campaign_id,revision,event_id,channels,platform_defaults,milestones,approved_by,approved_at FROM public.social_generation_policies;
CREATE FUNCTION public.record_social_policy_revision() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
 IF TG_OP='INSERT' OR NEW.revision IS DISTINCT FROM OLD.revision THEN
   INSERT INTO social_generation_policy_revisions VALUES(NEW.campaign_id,NEW.revision,NEW.event_id,NEW.channels,NEW.platform_defaults,NEW.milestones,NEW.approved_by,NEW.approved_at);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER social_policy_revision AFTER INSERT OR UPDATE ON public.social_generation_policies FOR EACH ROW EXECUTE FUNCTION public.record_social_policy_revision();

-- Existing post approvals are independent of a changed future generation policy.
CREATE OR REPLACE FUNCTION public.social_campaign_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
  NEW.version:=OLD.version+1;
  IF NEW.needs_review AND (NOT OLD.needs_review OR ROW(NEW.current_event_snapshot,NEW.review_reason) IS DISTINCT FROM ROW(OLD.current_event_snapshot,OLD.review_reason)) THEN
    NEW.generated_through:=NULL; NEW.next_generation_at:=now();
    UPDATE social_posts SET status='draft',planned_at=COALESCE(planned_at,scheduled_at,social_slot_scheduled_at(scheduled_date,time_slot)),scheduled_at=NULL,next_attempt_at=NULL,
      publication_consented_at=NULL,publication_consented_by=NULL,needs_review=true,
      review_reason=COALESCE(NEW.review_reason,'Campaign settings changed.'),version=version+1,updated_at=now()
    WHERE campaign_id=NEW.id AND status IN ('draft','proposed','scheduled','due');
  END IF;
  IF OLD.needs_review AND NOT NEW.needs_review AND NOT has_perm('social','publish') AND auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'Permission denied: social.publish'; END IF;
  IF NEW.status='archived' AND OLD.status IS DISTINCT FROM NEW.status THEN
    UPDATE social_posts SET status='cancelled',scheduled_at=NULL,next_attempt_at=NULL,publication_consented_at=NULL,publication_consented_by=NULL,retryable=false
      WHERE campaign_id=NEW.id AND (status IN ('draft','proposed','scheduled','due') OR (status='failed' AND NOT reconciliation_required AND external_id IS NULL AND provider_processing_started_at IS NULL));
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.guard_social_campaign_publication() RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
 IF auth.role()='service_role' THEN RETURN NEW; END IF;
 IF TG_OP='INSERT' THEN
   IF NEW.status<>'draft' AND NOT has_perm('social','publish') THEN RAISE EXCEPTION 'Permission denied: social.publish'; END IF;
 ELSE
   IF pg_trigger_depth()>1 AND NEW.status='draft' THEN RETURN NEW; END IF;
   IF NEW.status='archived' AND OLD.status<>'archived' AND NOT has_perm('social','delete') THEN RAISE EXCEPTION 'Permission denied: social.delete'; END IF;
   IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status<>'archived' AND NOT has_perm('social','publish') THEN RAISE EXCEPTION 'Permission denied: social.publish'; END IF;
   IF OLD.status='draft' AND NEW.status='active' AND (current_setting('wmcc.approving_campaign',true) IS DISTINCT FROM OLD.id::text
     OR current_user IS DISTINCT FROM pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid='public.social_campaigns'::regclass))) THEN RAISE EXCEPTION 'Approve the campaign plan before activation.'; END IF;
   IF NEW.event_id IS DISTINCT FROM OLD.event_id THEN RAISE EXCEPTION 'Update the linked event through the campaign editor.'; END IF;
   IF NEW.event_id IS NOT NULL AND ROW(NEW.starts_on,NEW.ends_on,NEW.derived_ends_at) IS DISTINCT FROM ROW(OLD.starts_on,OLD.ends_on,OLD.derived_ends_at) THEN
     RAISE EXCEPTION 'Event-linked campaign dates are derived from the event.';
   END IF;
   IF ROW(NEW.event_id,NEW.default_channels,NEW.platform_defaults) IS DISTINCT FROM ROW(OLD.event_id,OLD.default_channels,OLD.platform_defaults)
     AND OLD.status='active' THEN RAISE EXCEPTION 'Update the approved policy through the campaign editor.'; END IF;
   IF ROW(NEW.generation_enabled,NEW.generation_horizon_days,NEW.generation_lead_days) IS DISTINCT FROM ROW(OLD.generation_enabled,OLD.generation_horizon_days,OLD.generation_lead_days)
     AND OLD.status='active' THEN RAISE EXCEPTION 'Update generation settings through the approved policy.'; END IF;
 END IF;
 RETURN NEW;
END $$;

GRANT EXECUTE ON FUNCTION public.social_event_snapshot(bigint) TO service_role;
CREATE FUNCTION public.save_social_campaign_settings_v2(
 p_actor uuid,p_id uuid,p_version integer,p_fields jsonb,p_event_version integer,p_schedules jsonb,p_event_snapshot jsonb,p_ends_at timestamptz,p_has_occurrences boolean
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE c social_campaigns%ROWTYPE; new_event bigint:=NULLIF(p_fields->>'event_id','')::bigint; new_channels social_post_channel[];
  new_defaults jsonb:=COALESCE(p_fields->'platform_defaults','{}'::jsonb); policy_changed boolean; event_changed boolean; end_date date;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR public.has_permission_for_user(p_actor,'social','edit') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied: social.edit'; END IF;
 IF new_event IS NOT NULL THEN PERFORM id FROM events WHERE id=new_event FOR SHARE; END IF;
 SELECT * INTO c FROM social_campaigns WHERE id=p_id FOR UPDATE;
 IF public.social_campaign_approval_pending(p_id) AND public.has_permission_for_user(p_actor,'social','publish') IS NOT TRUE THEN RAISE EXCEPTION 'This campaign is awaiting approval. Ask a publisher to request revisions before editing.'; END IF;
 IF c.id IS NULL OR c.version IS DISTINCT FROM p_version OR c.status='archived' THEN RAISE EXCEPTION 'Campaign changed. Reload before saving.'; END IF;
 SELECT COALESCE(array_agg(value::social_post_channel),'{}') INTO new_channels FROM jsonb_array_elements_text(p_fields->'default_channels');
 event_changed:=c.event_id IS DISTINCT FROM new_event;
 policy_changed:=event_changed OR c.default_channels IS DISTINCT FROM new_channels OR c.platform_defaults IS DISTINCT FROM new_defaults;
 IF public.social_campaign_approval_pending(p_id) AND policy_changed THEN RAISE EXCEPTION 'Request revisions before changing the linked event, channels, or defaults.'; END IF;
 IF c.status='active' AND policy_changed AND public.has_permission_for_user(p_actor,'social','publish') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied: social.publish'; END IF;
 IF event_changed AND new_event IS NOT NULL THEN
   IF NOT p_has_occurrences OR NOT EXISTS(SELECT 1 FROM events WHERE id=new_event AND version=p_event_version AND publication_status<>'archived'
     AND (c.status<>'active' OR publication_status='published')) THEN RAISE EXCEPTION 'The new event changed or has no eligible occurrences.'; END IF;
   PERFORM id FROM event_schedules WHERE event_id=new_event FOR SHARE;
   IF (SELECT COALESCE(jsonb_agg(jsonb_build_array(id,version,cancelled) ORDER BY id),'[]'::jsonb) FROM event_schedules WHERE event_id=new_event) IS DISTINCT FROM p_schedules THEN RAISE EXCEPTION 'Event schedules changed. Reload before saving.'; END IF;
   end_date:=(p_ends_at AT TIME ZONE 'America/Toronto')::date;
   IF end_date IS NOT NULL AND end_date<(c.created_at AT TIME ZONE 'America/Toronto')::date THEN RAISE EXCEPTION 'The new event ends before this campaign was created.'; END IF;
 END IF;
 IF event_changed THEN
   UPDATE social_posts SET status='draft',planned_at=COALESCE(planned_at,scheduled_at,social_slot_scheduled_at(scheduled_date,time_slot)),scheduled_at=NULL,next_attempt_at=NULL,
     publication_consented_at=NULL,publication_consented_by=NULL,needs_review=true,review_reason='The linked event changed. Review this post.'
   WHERE campaign_id=c.id AND source_schedule_id IS NOT NULL AND status IN ('draft','proposed','scheduled','due');
 END IF;
 UPDATE social_campaigns SET name=p_fields->>'name',description=COALESCE(p_fields->>'description',''),event_id=new_event,
   starts_on=CASE WHEN event_changed AND new_event IS NOT NULL THEN (c.created_at AT TIME ZONE 'America/Toronto')::date WHEN new_event IS NULL THEN NULLIF(p_fields->>'starts_on','')::date ELSE c.starts_on END,
   ends_on=CASE WHEN event_changed AND new_event IS NOT NULL THEN end_date WHEN new_event IS NULL THEN NULLIF(p_fields->>'ends_on','')::date ELSE c.ends_on END,
   derived_ends_at=CASE WHEN event_changed THEN CASE WHEN new_event IS NOT NULL THEN p_ends_at ELSE NULL END ELSE c.derived_ends_at END,
   default_channels=new_channels,platform_defaults=new_defaults,default_assigned_to=NULLIF(p_fields->>'default_assigned_to','')::uuid,
   schedule_event_snapshot=CASE WHEN event_changed THEN COALESCE(p_event_snapshot,'{}'::jsonb) ELSE c.schedule_event_snapshot END,
   current_event_snapshot=CASE WHEN event_changed THEN COALESCE(p_event_snapshot,'{}'::jsonb) ELSE c.current_event_snapshot END,
   generation_enabled=CASE WHEN event_changed THEN (new_event IS NOT NULL AND c.status='active') ELSE c.generation_enabled END,
   next_generation_at=CASE WHEN policy_changed AND new_event IS NOT NULL AND c.status='active' THEN now() WHEN new_event IS NULL THEN NULL ELSE c.next_generation_at END
 WHERE id=c.id;
 IF c.status='active' AND policy_changed THEN
   IF new_event IS NULL THEN UPDATE social_generation_policies SET authorized=false WHERE campaign_id=c.id;
   ELSE INSERT INTO social_generation_policies(campaign_id,event_id,channels,platform_defaults,approved_by)
     VALUES(c.id,new_event,new_channels,new_defaults,p_actor)
     ON CONFLICT(campaign_id) DO UPDATE SET event_id=EXCLUDED.event_id,channels=EXCLUDED.channels,platform_defaults=EXCLUDED.platform_defaults,
       approved_by=EXCLUDED.approved_by,approved_at=now(),authorized=true,revision=social_generation_policies.revision+1;
   END IF;
 END IF;
 INSERT INTO audit_logs(user_id,entity_type,entity_id,action,detail) VALUES(p_actor,'social_campaign',c.id::text,'update_settings',CASE WHEN policy_changed THEN 'Policy updated' ELSE 'Settings updated' END);
 RETURN c.id;
END $$;
REVOKE ALL ON FUNCTION public.save_social_campaign_settings_v2(uuid,uuid,integer,jsonb,integer,jsonb,jsonb,timestamptz,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.save_social_campaign_settings_v2(uuid,uuid,integer,jsonb,integer,jsonb,jsonb,timestamptz,boolean) TO service_role;
COMMIT;
