BEGIN;
CREATE TABLE public.social_generation_suppressions (
  campaign_id uuid NOT NULL REFERENCES public.social_campaigns(id) ON DELETE CASCADE,
  source_schedule_id uuid NOT NULL, source_date date NOT NULL, milestone integer NOT NULL,
  channel social_post_channel NOT NULL, reason text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now(),
  retained_schedule_id uuid,retained_source_date date,retained_milestone integer,retained_channel social_post_channel,resolved_at timestamptz,
  PRIMARY KEY(campaign_id,source_schedule_id,source_date,milestone,channel)
);
CREATE INDEX social_generation_suppressions_window_idx ON public.social_generation_suppressions(campaign_id,source_date,source_schedule_id,milestone,channel) WHERE resolved_at IS NULL;
ALTER TABLE public.social_generation_suppressions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.social_generation_suppressions FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.social_generation_suppressions TO authenticated;
CREATE POLICY social_generation_suppressions_read ON public.social_generation_suppressions FOR SELECT TO authenticated USING(has_perm('social','view'));
CREATE FUNCTION public.social_schedule_review_pending(p_campaign_id uuid,p_schedule_id uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=public AS $$ SELECT false $$;

-- Existing active campaigns adopt the policy using an existing authorized publisher.
INSERT INTO public.social_generation_policies(campaign_id,event_id,channels,platform_defaults,approved_by)
SELECT c.id,c.event_id,c.default_channels,c.platform_defaults,
  COALESCE((SELECT p.publication_consented_by FROM public.social_posts p WHERE p.campaign_id=c.id
    AND p.publication_consented_by IS NOT NULL
    ORDER BY p.publication_consented_at DESC NULLS LAST,p.id LIMIT 1),
    c.created_by)
FROM public.social_campaigns c JOIN public.events e ON e.id=c.event_id
WHERE c.status='active' AND e.publication_status='published'
ON CONFLICT(campaign_id) DO NOTHING;
SELECT set_config('request.jwt.claim.role','service_role',true);
UPDATE public.social_campaigns c SET generation_enabled=true,next_generation_at=now()
  FROM public.social_generation_policies p WHERE p.campaign_id=c.id AND c.status='active';
WITH targets AS MATERIALIZED (
 SELECT p.id,COALESCE(p.publication_consented_by,p.created_by) AS actor
 FROM public.social_posts p JOIN public.social_campaigns c ON c.id=p.campaign_id
 WHERE c.event_id IS NOT NULL AND p.source_schedule_id IS NOT NULL AND p.status IN ('proposed','scheduled','due')
   AND p.reminder_milestone NOT IN ('28','21','14','10','7','4','2','0','two_weeks','ten_days','one_week','four_days','two_days','event_day')
), held AS (
 UPDATE public.social_posts p SET status='draft',planned_at=COALESCE(p.planned_at,p.scheduled_at,public.social_slot_scheduled_at(p.scheduled_date,p.time_slot)),
   scheduled_at=NULL,next_attempt_at=NULL,publication_consented_at=NULL,publication_consented_by=NULL,plan_origin='customized',
   needs_review=true,review_reason='This legacy automatic milestone is outside the new policy. Review before publishing.'
 FROM targets WHERE p.id=targets.id RETURNING p.id,targets.actor
)
INSERT INTO public.audit_logs(user_id,entity_type,entity_id,action,detail)
 SELECT actor,'social_post',id::text,'hold_legacy_milestone','Outside the approved eight-milestone policy.' FROM held;
SELECT set_config('request.jwt.claim.role','',true);

CREATE FUNCTION public.persist_authorized_social_generation(
  p_campaign_id uuid,p_policy_revision integer,p_event_version integer,p_schedules jsonb,
  p_candidates jsonb,p_through date,p_auto_suppressed jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE c social_campaigns%ROWTYPE; policy social_generation_policies%ROWTYPE; e events%ROWTYPE;
  item jsonb; content jsonb; ch social_post_channel; platform social_schedule_platform;
  candidate timestamptz; occurrence_at timestamptz; local_date date; urls text[]; alts text[];
  valid boolean; reason text; added integer; inserted integer:=0; held integer:=0; suppressed integer:=0;
  publisher_valid boolean; old_claims text:=current_setting('request.jwt.claims',true);
  old_sub text:=current_setting('request.jwt.claim.sub',true); old_role text:=current_setting('request.jwt.claim.role',true);
  v_platform social_schedule_platform; owner_post social_posts%ROWTYPE;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'Service role required.'; END IF;
  IF jsonb_typeof(p_candidates) IS DISTINCT FROM 'array' OR jsonb_array_length(p_candidates)>500
    OR jsonb_typeof(p_auto_suppressed) IS DISTINCT FROM 'array' OR jsonb_array_length(p_auto_suppressed)>5000 THEN RAISE EXCEPTION 'Invalid generation batch.'; END IF;
  SELECT * INTO e FROM events WHERE id=(SELECT event_id FROM social_campaigns WHERE id=p_campaign_id) FOR SHARE;
  SELECT * INTO c FROM social_campaigns WHERE id=p_campaign_id FOR UPDATE;
  SELECT * INTO policy FROM social_generation_policies WHERE campaign_id=p_campaign_id FOR SHARE;
  IF c.id IS NULL OR policy.campaign_id IS NULL OR c.event_id IS DISTINCT FROM e.id OR e.publication_status<>'published'
    OR e.version IS DISTINCT FROM p_event_version OR c.status<>'active' OR c.needs_review OR NOT c.generation_enabled
    OR NOT policy.authorized OR policy.revision IS DISTINCT FROM p_policy_revision OR policy.event_id IS DISTINCT FROM c.event_id
    OR policy.channels IS DISTINCT FROM c.default_channels OR policy.platform_defaults IS DISTINCT FROM c.platform_defaults THEN
    RAISE EXCEPTION 'Campaign, event or approved policy changed.';
  END IF;
  PERFORM id FROM event_schedules WHERE event_id=e.id FOR SHARE;
  IF (SELECT COALESCE(jsonb_agg(jsonb_build_array(id,version,cancelled) ORDER BY id),'[]'::jsonb) FROM event_schedules WHERE event_id=e.id) IS DISTINCT FROM p_schedules THEN
    RAISE EXCEPTION 'Event schedules changed.';
  END IF;
  publisher_valid:=public.has_permission_for_user(policy.approved_by,'social','publish') IS TRUE;
  FOR v_platform IN SELECT DISTINCT CASE WHEN value->>'channel' LIKE 'instagram_%' THEN 'instagram'::social_schedule_platform WHEN value->>'channel'='whatsapp' THEN 'whatsapp'::social_schedule_platform ELSE 'tiktok'::social_schedule_platform END FROM jsonb_array_elements(p_candidates) ORDER BY 1 LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('social-exact:'||v_platform::text,0));
  END LOOP;
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',policy.approved_by::text,'role','authenticated')::text,true);
  PERFORM set_config('request.jwt.claim.sub',policy.approved_by::text,true);
  PERFORM set_config('request.jwt.claim.role','authenticated',true);
  FOR item IN SELECT value FROM jsonb_array_elements(p_auto_suppressed) LOOP
    IF NOT EXISTS(SELECT 1 FROM event_schedules WHERE id=(item->>'schedule_id')::uuid AND event_id=e.id AND NOT cancelled)
      OR (item->>'milestone')::integer NOT IN (28,21,14,10,7,4,2,0) OR NOT ((item->>'channel')::social_post_channel=ANY(policy.channels)) THEN
      RAISE EXCEPTION 'Invalid suppressed generation identity.';
    END IF;
    INSERT INTO social_generation_suppressions(campaign_id,source_schedule_id,source_date,milestone,channel,reason,retained_schedule_id,retained_source_date,retained_milestone,retained_channel)
      VALUES(c.id,(item->>'schedule_id')::uuid,(item->>'source_date')::date,(item->>'milestone')::integer,(item->>'channel')::social_post_channel,'overlapping occurrence',NULLIF(item->>'retained_schedule_id','')::uuid,NULLIF(item->>'retained_source_date','')::date,NULLIF(item->>'retained_milestone','')::integer,NULLIF(item->>'retained_channel','')::social_post_channel)
      ON CONFLICT(campaign_id,source_schedule_id,source_date,milestone,channel) DO UPDATE SET reason=EXCLUDED.reason,recorded_at=now(),retained_schedule_id=EXCLUDED.retained_schedule_id,retained_source_date=EXCLUDED.retained_source_date,retained_milestone=EXCLUDED.retained_milestone,retained_channel=EXCLUDED.retained_channel,resolved_at=NULL;
  END LOOP;
  FOR item IN SELECT value FROM jsonb_array_elements(p_candidates) LOOP
    ch:=(item->>'channel')::social_post_channel;
    platform:=CASE WHEN ch::text LIKE 'instagram_%' THEN 'instagram'::social_schedule_platform WHEN ch='whatsapp' THEN 'whatsapp'::social_schedule_platform ELSE 'tiktok'::social_schedule_platform END;
    occurrence_at:=(item->>'occurrence_at')::timestamptz; candidate:=(item->>'scheduled_at')::timestamptz;
    local_date:=(candidate AT TIME ZONE 'America/Toronto')::date;
    IF NOT (ch=ANY(policy.channels)) OR (item->>'milestone')::integer NOT IN (28,21,14,10,7,4,2,0)
      OR NOT EXISTS(SELECT 1 FROM event_schedules WHERE id=(item->>'schedule_id')::uuid AND event_id=e.id AND NOT cancelled)
      OR candidate<=now() OR local_date<c.starts_on OR (c.derived_ends_at IS NOT NULL AND candidate>c.derived_ends_at) THEN
      RAISE EXCEPTION 'Invalid generation candidate.';
    END IF;
    IF social_schedule_review_pending(c.id,(item->>'schedule_id')::uuid) THEN CONTINUE; END IF;
    IF EXISTS(SELECT 1 FROM social_campaign_suppressions s WHERE s.campaign_id=c.id AND s.source_schedule_id=(item->>'schedule_id')::uuid
      AND s.source_date=(item->>'source_date')::date AND s.milestone=(item->>'milestone')::integer AND s.channel=ch) THEN CONTINUE; END IF;
    SELECT * INTO owner_post FROM social_posts p WHERE p.campaign_id=c.id AND p.schedule_platform=platform AND p.scheduled_date=local_date
      AND p.source_schedule_id IS NOT NULL AND p.plan_origin<>'customized' AND p.status<>'cancelled' AND NOT p.needs_review
      AND (p.source_schedule_id,p.source_date) IS DISTINCT FROM ((item->>'schedule_id')::uuid,(item->>'source_date')::date) ORDER BY p.source_occurrence_at NULLS LAST,p.id LIMIT 1;
    IF FOUND AND owner_post.plan_origin='automatic' AND owner_post.status='scheduled'
      AND owner_post.source_occurrence_at IS NOT NULL AND owner_post.source_occurrence_at>occurrence_at THEN
      FOR owner_post IN SELECT * FROM social_posts p WHERE p.campaign_id=c.id AND p.schedule_platform=platform AND p.scheduled_date=local_date
        AND p.source_occurrence_at>occurrence_at AND p.plan_origin='automatic' AND p.status='scheduled' AND NOT p.needs_review
        ORDER BY p.id FOR UPDATE LOOP
        UPDATE social_posts SET status='cancelled',scheduled_at=NULL,next_attempt_at=NULL,publication_consented_at=NULL,publication_consented_by=NULL,
          review_reason='Superseded by a nearer occurrence.' WHERE id=owner_post.id;
        INSERT INTO social_generation_suppressions(campaign_id,source_schedule_id,source_date,milestone,channel,reason,retained_schedule_id,retained_source_date,retained_milestone,retained_channel)
          VALUES(c.id,owner_post.source_schedule_id,owner_post.source_date,CASE owner_post.reminder_milestone WHEN 'two_weeks' THEN 14 WHEN 'ten_days' THEN 10 WHEN 'one_week' THEN 7 WHEN 'four_days' THEN 4 WHEN 'two_days' THEN 2 WHEN 'event_day' THEN 0 ELSE owner_post.reminder_milestone::integer END,owner_post.channel,'superseded by nearer occurrence',
            (item->>'schedule_id')::uuid,(item->>'source_date')::date,(item->>'milestone')::integer,ch)
          ON CONFLICT(campaign_id,source_schedule_id,source_date,milestone,channel) DO UPDATE SET reason=EXCLUDED.reason,recorded_at=now(),
            retained_schedule_id=EXCLUDED.retained_schedule_id,retained_source_date=EXCLUDED.retained_source_date,retained_milestone=EXCLUDED.retained_milestone,retained_channel=EXCLUDED.retained_channel,resolved_at=NULL;
        INSERT INTO audit_logs(user_id,entity_type,entity_id,action,detail) VALUES(policy.approved_by,'social_post',owner_post.id::text,'suppress_overlap','Superseded by a nearer occurrence.');
      END LOOP;
      SELECT * INTO owner_post FROM social_posts p WHERE p.campaign_id=c.id AND p.schedule_platform=platform AND p.scheduled_date=local_date
        AND p.source_schedule_id IS NOT NULL AND p.plan_origin<>'customized' AND p.status<>'cancelled' AND NOT p.needs_review
        AND (p.source_schedule_id,p.source_date) IS DISTINCT FROM ((item->>'schedule_id')::uuid,(item->>'source_date')::date) ORDER BY p.source_occurrence_at NULLS LAST,p.id LIMIT 1;
    END IF;
    IF FOUND THEN
      INSERT INTO social_generation_suppressions(campaign_id,source_schedule_id,source_date,milestone,channel,reason,retained_schedule_id,retained_source_date,retained_milestone,retained_channel)
        VALUES(c.id,(item->>'schedule_id')::uuid,(item->>'source_date')::date,(item->>'milestone')::integer,ch,'overlapping occurrence',owner_post.source_schedule_id,owner_post.source_date,
          CASE WHEN owner_post.reminder_milestone ~ '^(28|21|14|10|7|4|2|0)$' THEN owner_post.reminder_milestone::integer ELSE NULL END,owner_post.channel)
        ON CONFLICT(campaign_id,source_schedule_id,source_date,milestone,channel) DO UPDATE SET reason=EXCLUDED.reason,recorded_at=now(),retained_schedule_id=EXCLUDED.retained_schedule_id,retained_source_date=EXCLUDED.retained_source_date,retained_milestone=EXCLUDED.retained_milestone,retained_channel=EXCLUDED.retained_channel,resolved_at=NULL;
      suppressed:=suppressed+1; CONTINUE;
    END IF;
    content:=COALESCE(policy.platform_defaults->ch::text,policy.platform_defaults->CASE WHEN ch::text LIKE 'instagram_%' THEN 'instagram' WHEN ch='whatsapp' THEN 'whatsapp' ELSE 'tiktok' END);
    urls:=CASE WHEN (ch IN ('instagram_reel','tiktok_reel') AND policy.platform_defaults->ch::text IS NULL) OR content->'poster' IS NULL OR content->'poster'='null'::jsonb THEN '{}'::text[] ELSE ARRAY[content->'poster'->>'url'] END;
    alts:=CASE WHEN cardinality(urls)=0 THEN '{}'::text[] ELSE ARRAY[COALESCE(content->'poster'->>'alt_text','')] END;
    reason:=NULLIF(item->>'error','');
    valid:=COALESCE((item->>'valid')::boolean,false) AND publisher_valid;
    IF NOT publisher_valid THEN reason:='The policy approver no longer has publishing permission.'; END IF;
    IF ch='whatsapp' AND NOT EXISTS(SELECT 1 FROM whatsapp_accounts WHERE user_id=policy.approved_by) THEN valid:=false; reason:='The approved publisher needs to reconnect WhatsApp.'; END IF;
    WHILE EXISTS(SELECT 1 FROM social_posts p WHERE p.schedule_platform=platform AND
      p.status IN ('proposed','scheduled','due','processing','provider_processing','sent')
      AND COALESCE(p.scheduled_at,p.planned_at,social_slot_scheduled_at(p.scheduled_date,p.time_slot))=candidate) LOOP
      candidate:=candidate+interval '10 minutes';
      EXIT WHEN (candidate AT TIME ZONE 'America/Toronto')::date<>local_date OR ((item->>'milestone')::integer=0 AND candidate>occurrence_at);
    END LOOP;
    IF (candidate AT TIME ZONE 'America/Toronto')::date<>local_date OR (c.derived_ends_at IS NOT NULL AND candidate>c.derived_ends_at)
      OR ((item->>'milestone')::integer=0 AND (candidate>occurrence_at OR (candidate=occurrence_at AND (occurrence_at AT TIME ZONE 'America/Toronto')::time<>'00:00'::time))) THEN
      valid:=false; reason:='No valid publication time is available on the milestone date.'; candidate:=(item->>'scheduled_at')::timestamptz;
    END IF;
    INSERT INTO social_posts(campaign_id,title,caption,channel,schedule_platform,media_urls,media_alt_texts,hashtags,scheduled_date,planned_at,scheduled_at,
      source_schedule_id,source_date,reminder_milestone,source_occurrence_at,plan_origin,status,created_by,assigned_to,
      next_attempt_at,publication_consented_at,publication_consented_by,publisher_user_id,needs_review,review_reason)
    VALUES(c.id,item->>'title',CASE WHEN ch='instagram_story' THEN '' ELSE COALESCE(content->>'message','') END,ch,platform,urls,alts,'{}',local_date,candidate,
      CASE WHEN valid THEN candidate END,(item->>'schedule_id')::uuid,(item->>'source_date')::date,item->>'milestone',occurrence_at,'automatic',
      CASE WHEN valid THEN 'scheduled'::social_post_status ELSE 'draft'::social_post_status END,policy.approved_by,c.default_assigned_to,
      CASE WHEN valid THEN candidate END,CASE WHEN valid THEN now() END,CASE WHEN valid THEN policy.approved_by END,CASE WHEN valid THEN policy.approved_by END,
      NOT valid,CASE WHEN valid THEN NULL ELSE COALESCE(reason,'Generated content needs review.') END)
    ON CONFLICT(campaign_id,source_schedule_id,source_date,reminder_milestone,channel) DO UPDATE SET
      title=EXCLUDED.title,caption=EXCLUDED.caption,media_urls=EXCLUDED.media_urls,media_alt_texts=EXCLUDED.media_alt_texts,
      scheduled_date=EXCLUDED.scheduled_date,planned_at=EXCLUDED.planned_at,scheduled_at=EXCLUDED.scheduled_at,status=EXCLUDED.status,
      source_occurrence_at=EXCLUDED.source_occurrence_at,next_attempt_at=EXCLUDED.next_attempt_at,publication_consented_at=EXCLUDED.publication_consented_at,
      publication_consented_by=EXCLUDED.publication_consented_by,publisher_user_id=EXCLUDED.publisher_user_id,needs_review=EXCLUDED.needs_review,review_reason=EXCLUDED.review_reason
      WHERE social_posts.status='cancelled' AND EXISTS(SELECT 1 FROM social_generation_suppressions s WHERE s.campaign_id=c.id
        AND s.source_schedule_id=EXCLUDED.source_schedule_id AND s.source_date=EXCLUDED.source_date AND s.milestone=EXCLUDED.reminder_milestone::integer
        AND s.channel=EXCLUDED.channel AND s.reason='superseded by nearer occurrence' AND s.resolved_at IS NULL);
    GET DIAGNOSTICS added=ROW_COUNT; inserted:=inserted+added; IF added=1 AND NOT valid THEN held:=held+1; END IF;
    IF added=1 THEN UPDATE social_generation_suppressions SET resolved_at=now() WHERE campaign_id=c.id AND source_schedule_id=(item->>'schedule_id')::uuid
      AND source_date=(item->>'source_date')::date AND milestone=(item->>'milestone')::integer AND channel=ch AND resolved_at IS NULL; END IF;
  END LOOP;
  IF held>0 THEN
    PERFORM public.notify_social_publishers('social_generation_review','Generated social posts need review',
      held::text || CASE WHEN held=1 THEN ' generated post needs' ELSE ' generated posts need' END || ' attention before publishing.',
      'social_campaign',c.id::text);
  END IF;
  UPDATE social_campaigns SET generated_through=p_through,last_generated_at=now(),next_generation_at=now()+interval '1 day' WHERE id=c.id;
  PERFORM set_config('request.jwt.claims',COALESCE(old_claims,''),true);
  PERFORM set_config('request.jwt.claim.sub',COALESCE(old_sub,''),true);
  PERFORM set_config('request.jwt.claim.role',COALESCE(old_role,''),true);
  RETURN jsonb_build_object('inserted',inserted,'held',held,'suppressed',suppressed);
END $$;
REVOKE ALL ON FUNCTION public.persist_authorized_social_generation(uuid,integer,integer,jsonb,jsonb,date,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.persist_authorized_social_generation(uuid,integer,integer,jsonb,jsonb,date,jsonb) TO service_role;
COMMIT;
