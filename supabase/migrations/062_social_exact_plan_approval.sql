-- Install together with the exact-time application. Existing instants are preserved.
BEGIN;
DO $$ DECLARE c record; BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid='public.social_posts'::regclass AND contype='c'
    AND pg_get_constraintdef(oid) LIKE '%scheduled_at IS NULL%'
    AND pg_get_constraintdef(oid) LIKE '%time_slot IS NOT NULL%'
  LOOP EXECUTE format('ALTER TABLE public.social_posts DROP CONSTRAINT %I',c.conname); END LOOP;
END $$;
ALTER TABLE public.social_posts ADD CONSTRAINT social_post_exact_schedule_shape CHECK (
  (status IN ('draft','proposed','cancelled') AND scheduled_at IS NULL)
  OR (status NOT IN ('draft','proposed','cancelled') AND scheduled_date IS NOT NULL AND scheduled_at IS NOT NULL)
);
DROP INDEX public.social_posts_slot;
-- Resolve pre-existing future collisions by the nearest occurrence; never move an in-flight operation.
CREATE TEMP TABLE social_exact_migration_collisions ON COMMIT DROP AS
 SELECT id FROM (SELECT id,row_number() OVER(PARTITION BY schedule_platform,COALESCE(scheduled_at,planned_at,public.social_slot_scheduled_at(scheduled_date,time_slot))
   ORDER BY CASE WHEN status IN ('due','processing','provider_processing') THEN 0 ELSE 1 END,source_date NULLS LAST,created_at,id) AS priority
 FROM public.social_posts WHERE status IN ('proposed','scheduled','due','processing','provider_processing')
   AND COALESCE(scheduled_at,planned_at,public.social_slot_scheduled_at(scheduled_date,time_slot)) IS NOT NULL) ranked WHERE priority>1;
DO $$
DECLARE item record; p social_posts%ROWTYPE; old_instant timestamptz; candidate timestamptz; occurrence_at timestamptz;
BEGIN
 FOR item IN SELECT id FROM social_exact_migration_collisions ORDER BY id LOOP
   SELECT * INTO p FROM social_posts WHERE id=item.id FOR UPDATE;
   old_instant:=COALESCE(p.scheduled_at,p.planned_at,social_slot_scheduled_at(p.scheduled_date,p.time_slot));
   IF p.status IN ('due','processing','provider_processing') OR old_instant<=now() THEN
     RAISE EXCEPTION 'Existing historical or in-flight social reservations conflict at %. Reconcile them before this migration.',old_instant;
   END IF;
   candidate:=old_instant;
   LOOP
     candidate:=candidate+interval '10 minutes';
     EXIT WHEN p.source_schedule_id IS NOT NULL AND (candidate AT TIME ZONE 'America/Toronto')::date<>(old_instant AT TIME ZONE 'America/Toronto')::date;
     EXIT WHEN NOT EXISTS(SELECT 1 FROM social_posts other WHERE other.id<>p.id AND other.schedule_platform=p.schedule_platform
       AND other.status IN ('proposed','scheduled','due','processing','provider_processing')
       AND COALESCE(other.scheduled_at,other.planned_at,social_slot_scheduled_at(other.scheduled_date,other.time_slot))=candidate);
   END LOOP;
   IF p.source_schedule_id IS NOT NULL AND p.reminder_milestone IN ('event_day','0') THEN
     SELECT (p.source_date::timestamp+(s.start_at AT TIME ZONE s.time_zone)::time) AT TIME ZONE s.time_zone INTO occurrence_at
       FROM event_schedules s WHERE s.id=p.source_schedule_id;
   ELSE occurrence_at:=NULL; END IF;
   IF p.source_schedule_id IS NOT NULL AND ((candidate AT TIME ZONE 'America/Toronto')::date<>(old_instant AT TIME ZONE 'America/Toronto')::date
      OR (occurrence_at IS NOT NULL AND (candidate>occurrence_at OR (candidate=occurrence_at AND (occurrence_at AT TIME ZONE 'America/Toronto')::time<>'00:00'::time)))) THEN
     UPDATE social_posts SET status='draft',planned_at=old_instant,scheduled_at=NULL,next_attempt_at=NULL,publication_consented_at=NULL,publication_consented_by=NULL,
       needs_review=true,review_reason='The previous reservation conflicts and needs a new time.' WHERE id=p.id;
   ELSE
     UPDATE social_posts SET planned_at=candidate,scheduled_at=CASE WHEN p.status='proposed' THEN NULL ELSE candidate END,
       scheduled_date=(candidate AT TIME ZONE 'America/Toronto')::date,time_slot=NULL,
       next_attempt_at=CASE WHEN p.status='proposed' THEN NULL ELSE candidate END WHERE id=p.id;
   END IF;
   INSERT INTO audit_logs(user_id,entity_type,entity_id,action,detail) VALUES(COALESCE(p.publication_consented_by,p.created_by),'social_post',p.id::text,
     'migrate_exact_reservation','Previous instant: '||old_instant::text||'; proposed resolution: '||candidate::text);
 END LOOP;
END $$;
CREATE UNIQUE INDEX social_posts_exact_reservation ON public.social_posts
  (schedule_platform,COALESCE(scheduled_at,planned_at,public.social_slot_scheduled_at(scheduled_date,time_slot)))
  WHERE status IN ('proposed','scheduled','due','processing','provider_processing');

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
      OR current_user IS DISTINCT FROM pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid='public.social_campaigns'::regclass))) THEN
      RAISE EXCEPTION 'Approve the campaign plan before activation.';
    END IF;
    IF OLD.status='active' AND NEW.status='active' AND
      ROW(NEW.event_id,NEW.starts_on,NEW.ends_on,NEW.default_channels,NEW.generation_enabled,NEW.generation_horizon_days,NEW.generation_lead_days)
      IS DISTINCT FROM ROW(OLD.event_id,OLD.starts_on,OLD.ends_on,OLD.default_channels,OLD.generation_enabled,OLD.generation_horizon_days,OLD.generation_lead_days)
      THEN NEW.status:='draft'; END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TABLE public.social_generation_policies (
  campaign_id uuid PRIMARY KEY REFERENCES public.social_campaigns(id) ON DELETE CASCADE,
  event_id bigint NOT NULL REFERENCES public.events(id) ON DELETE RESTRICT,
  revision integer NOT NULL DEFAULT 1,
  channels social_post_channel[] NOT NULL,
  platform_defaults jsonb NOT NULL,
  milestones integer[] NOT NULL DEFAULT ARRAY[28,21,14,10,7,4,2,0],
  approved_by uuid NOT NULL REFERENCES auth.users(id),
  approved_at timestamptz NOT NULL DEFAULT now(),
  authorized boolean NOT NULL DEFAULT true
);
ALTER TABLE public.social_generation_policies ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.social_generation_policies FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.social_generation_policies TO authenticated;
CREATE POLICY social_generation_policy_read ON public.social_generation_policies FOR SELECT TO authenticated USING (has_perm('social','view'));

CREATE FUNCTION public.approve_existing_social_campaign_plan(
  p_actor uuid,p_email text,p_campaign_id uuid,p_expected_version integer,p_event_version integer,p_schedules jsonb,p_post_versions jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_campaign_id uuid:=p_campaign_id; campaign social_campaigns%ROWTYPE; post social_posts%ROWTYPE;
  candidate timestamptz; adjusted integer:=0; old_claims text:=current_setting('request.jwt.claims',true);
  old_sub text:=current_setting('request.jwt.claim.sub',true); old_role text:=current_setting('request.jwt.claim.role',true);
  v_platform social_schedule_platform; event_midnight boolean;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' OR public.has_permission_for_user(p_actor,'social','edit') IS NOT TRUE
    OR public.has_permission_for_user(p_actor,'social','publish') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied: social.edit and social.publish'; END IF;
  PERFORM id FROM events WHERE id=(SELECT event_id FROM social_campaigns WHERE id=v_campaign_id) FOR SHARE;
  SELECT * INTO campaign FROM social_campaigns WHERE id=v_campaign_id FOR UPDATE;
  IF campaign.status='active' AND p_expected_version IS NULL THEN RETURN jsonb_build_object('id',v_campaign_id,'adjusted',0,'already_saved',true); END IF;
  IF p_expected_version IS NOT NULL AND campaign.version IS DISTINCT FROM p_expected_version THEN RAISE EXCEPTION 'Campaign changed. Reload before approving.'; END IF;
  IF campaign.status<>'draft' OR campaign.needs_review THEN RAISE EXCEPTION 'Campaign is not ready for approval.'; END IF;
  IF campaign.event_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM events WHERE id=campaign.event_id AND publication_status='published') THEN RAISE EXCEPTION 'Publish the linked event first.'; END IF;
  IF campaign.event_id IS NOT NULL THEN
    IF NOT EXISTS(SELECT 1 FROM events WHERE id=campaign.event_id AND version=p_event_version) THEN RAISE EXCEPTION 'Event changed. Reload before approving.'; END IF;
    PERFORM id FROM event_schedules WHERE event_id=campaign.event_id FOR SHARE;
    IF (SELECT COALESCE(jsonb_agg(jsonb_build_array(id,version,cancelled) ORDER BY id),'[]'::jsonb) FROM event_schedules WHERE event_id=campaign.event_id) IS DISTINCT FROM p_schedules THEN
      RAISE EXCEPTION 'Event schedules changed. Reload before approving.';
    END IF;
  END IF;
  PERFORM id FROM social_posts WHERE social_posts.campaign_id=v_campaign_id AND status IN ('draft','proposed') ORDER BY id FOR UPDATE;
  IF NOT EXISTS(SELECT 1 FROM social_posts WHERE social_posts.campaign_id=v_campaign_id AND status IN ('draft','proposed')) THEN RAISE EXCEPTION 'Add at least one post before approval.'; END IF;
  IF p_post_versions IS NOT NULL AND (
    (SELECT count(*) FROM social_posts WHERE social_posts.campaign_id=v_campaign_id AND status IN ('draft','proposed')) <> jsonb_array_length(p_post_versions)
    OR EXISTS(SELECT 1 FROM social_posts p WHERE p.campaign_id=v_campaign_id AND p.status IN ('draft','proposed') AND NOT EXISTS(
      SELECT 1 FROM jsonb_to_recordset(p_post_versions) AS x(id uuid,version integer) WHERE x.id=p.id AND x.version=p.version))
  ) THEN RAISE EXCEPTION 'A post changed. Reload before approving.'; END IF;
  FOR v_platform IN SELECT DISTINCT schedule_platform FROM social_posts WHERE social_posts.campaign_id=v_campaign_id ORDER BY schedule_platform LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('social-exact:'||v_platform::text,0));
  END LOOP;
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',p_actor::text,'role','authenticated','email',p_email)::text,true);
  PERFORM set_config('request.jwt.claim.sub',p_actor::text,true);
  PERFORM set_config('request.jwt.claim.role','authenticated',true);
  PERFORM set_config('wmcc.approving_campaign',v_campaign_id::text,true);
  UPDATE social_campaigns SET status='active',generation_enabled=(event_id IS NOT NULL),
    next_generation_at=CASE WHEN event_id IS NOT NULL THEN now() ELSE NULL END WHERE id=v_campaign_id;
  FOR post IN SELECT * FROM social_posts WHERE social_posts.campaign_id=v_campaign_id AND status IN ('draft','proposed') ORDER BY planned_at,
    CASE channel WHEN 'instagram_feed' THEN 1 WHEN 'instagram_story' THEN 2 WHEN 'instagram_reel' THEN 3 ELSE 4 END,id FOR UPDATE LOOP
    IF post.planned_at IS NULL OR post.planned_at<=now() THEN RAISE EXCEPTION 'Post "%" needs a future time.',post.title; END IF;
    IF (post.channel<>'instagram_story' AND btrim(post.caption)='') OR (post.channel<>'whatsapp' AND cardinality(post.media_urls)=0)
      OR (post.channel='instagram_feed' AND EXISTS(SELECT 1 FROM unnest(post.media_alt_texts) a WHERE btrim(a)='')) THEN
      RAISE EXCEPTION 'Post "%" has incomplete platform content.',post.title;
    END IF;
    candidate:=post.planned_at;
    WHILE EXISTS(SELECT 1 FROM social_posts p WHERE p.id<>post.id AND p.schedule_platform=post.schedule_platform
      AND p.status IN ('proposed','scheduled','due','processing','provider_processing','sent')
      AND COALESCE(p.scheduled_at,p.planned_at,social_slot_scheduled_at(p.scheduled_date,p.time_slot))=candidate) LOOP
      candidate:=candidate+interval '10 minutes';
      EXIT WHEN post.plan_origin='automatic' AND ((candidate AT TIME ZONE 'America/Toronto')::date<>(post.planned_at AT TIME ZONE 'America/Toronto')::date
        OR (post.reminder_milestone='0' AND candidate>post.source_occurrence_at));
    END LOOP;
    IF campaign.event_id IS NOT NULL AND (candidate AT TIME ZONE 'America/Toronto')::date<campaign.starts_on THEN RAISE EXCEPTION 'Post is before the campaign start.'; END IF;
    IF post.plan_origin='automatic' THEN
      event_midnight := (post.source_occurrence_at AT TIME ZONE 'America/Toronto')::time='00:00'::time;
      IF post.source_occurrence_at IS NULL OR (candidate AT TIME ZONE 'America/Toronto')::date<>(post.planned_at AT TIME ZONE 'America/Toronto')::date
        OR (campaign.derived_ends_at IS NOT NULL AND candidate>campaign.derived_ends_at)
        OR (post.reminder_milestone='0' AND (candidate>post.source_occurrence_at OR (candidate=post.source_occurrence_at AND NOT event_midnight))) THEN
        RAISE EXCEPTION 'Post "%" has an unresolved time collision.',post.title;
      END IF;
    END IF;
    IF candidate<>post.planned_at THEN adjusted:=adjusted+1; END IF;
    UPDATE social_posts SET status='scheduled',scheduled_at=candidate,planned_at=candidate,
      scheduled_date=(candidate AT TIME ZONE 'America/Toronto')::date,time_slot=NULL,
      next_attempt_at=candidate,publication_consented_at=now(),publication_consented_by=p_actor,
      publisher_user_id=p_actor,needs_review=false,review_reason=NULL,version=version+1,updated_at=now() WHERE id=post.id;
  END LOOP;
  IF campaign.event_id IS NOT NULL THEN
    INSERT INTO social_generation_policies(campaign_id,event_id,channels,platform_defaults,approved_by)
      VALUES(v_campaign_id,campaign.event_id,campaign.default_channels,campaign.platform_defaults,p_actor)
      ON CONFLICT(campaign_id) DO UPDATE SET event_id=EXCLUDED.event_id,channels=EXCLUDED.channels,platform_defaults=EXCLUDED.platform_defaults,approved_by=EXCLUDED.approved_by,approved_at=now(),authorized=true,revision=social_generation_policies.revision+1;
  END IF;
  INSERT INTO audit_logs(user_id,entity_type,entity_id,action,detail) VALUES(p_actor,'social_campaign',v_campaign_id::text,'approve_plan',adjusted::text||' adjusted');
  PERFORM set_config('request.jwt.claims',COALESCE(old_claims,''),true);
  PERFORM set_config('request.jwt.claim.sub',COALESCE(old_sub,''),true);
  PERFORM set_config('request.jwt.claim.role',COALESCE(old_role,''),true);
  RETURN jsonb_build_object('id',v_campaign_id,'adjusted',adjusted,'already_saved',false);
END $$;

CREATE FUNCTION public.approve_new_social_campaign_plan(
  p_actor uuid,p_email text,p_request_id uuid,p_campaign jsonb,p_posts jsonb,
  p_event_version integer,p_schedules jsonb,p_event_snapshot jsonb,
  p_derived_ends_at timestamptz,p_suppressed jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_campaign_id uuid;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' OR public.has_permission_for_user(p_actor,'social','edit') IS NOT TRUE
    OR public.has_permission_for_user(p_actor,'social','publish') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied: social.edit and social.publish'; END IF;
  v_campaign_id:=save_new_social_campaign_plan(p_actor,p_request_id,p_campaign,p_posts,p_event_version,p_schedules,p_event_snapshot,p_derived_ends_at,p_suppressed);
  RETURN approve_existing_social_campaign_plan(p_actor,p_email,v_campaign_id,NULL,p_event_version,p_schedules,NULL);
END $$;
REVOKE ALL ON FUNCTION public.approve_existing_social_campaign_plan(uuid,text,uuid,integer,integer,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.approve_existing_social_campaign_plan(uuid,text,uuid,integer,integer,jsonb,jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.approve_new_social_campaign_plan(uuid,text,uuid,jsonb,jsonb,integer,jsonb,jsonb,timestamptz,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.approve_new_social_campaign_plan(uuid,text,uuid,jsonb,jsonb,integer,jsonb,jsonb,timestamptz,jsonb) TO service_role;
COMMIT;
