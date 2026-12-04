-- Draft plans preserve exact proposed instants without reserving delivery capacity.
BEGIN;
ALTER TABLE public.social_campaigns ADD COLUMN derived_ends_at timestamptz;
ALTER TABLE public.social_posts ADD COLUMN planned_at timestamptz;
ALTER TABLE public.social_posts ADD COLUMN source_occurrence_at timestamptz;
-- Replaced when the approval handoff is installed.
CREATE FUNCTION public.social_campaign_approval_pending(uuid) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
CREATE FUNCTION public.social_post_approval_pending(uuid) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
CREATE FUNCTION public.invalidate_social_campaign_handoff(uuid,text) RETURNS void LANGUAGE plpgsql AS $$ BEGIN RETURN; END $$;
CREATE FUNCTION public.apply_social_recurrence_reduction(uuid,jsonb,jsonb) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
ALTER TABLE public.social_posts ADD COLUMN plan_origin text NOT NULL DEFAULT 'manual'
  CHECK (plan_origin IN ('manual','automatic','customized'));
UPDATE public.social_posts SET planned_at=public.social_slot_scheduled_at(scheduled_date,time_slot)
  WHERE status IN ('draft','proposed') AND scheduled_date IS NOT NULL AND time_slot IS NOT NULL;

CREATE TABLE public.social_campaign_plan_requests (
  request_id uuid PRIMARY KEY,
  actor_id uuid NOT NULL REFERENCES auth.users(id),
  payload_hash text NOT NULL,
  campaign_id uuid NOT NULL REFERENCES public.social_campaigns(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.social_campaign_plan_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.social_campaign_plan_requests FROM PUBLIC, anon, authenticated;

CREATE TABLE public.social_campaign_suppressions (
  campaign_id uuid NOT NULL REFERENCES public.social_campaigns(id) ON DELETE CASCADE,
  source_schedule_id uuid NOT NULL,
  source_date date NOT NULL,
  milestone integer NOT NULL CHECK (milestone IN (28,21,14,10,7,4,2,0)),
  channel social_post_channel NOT NULL,
  PRIMARY KEY(campaign_id,source_schedule_id,source_date,milestone,channel)
);
ALTER TABLE public.social_campaign_suppressions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.social_campaign_suppressions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.social_campaign_suppressions TO authenticated;
CREATE POLICY social_campaign_suppressions_read ON public.social_campaign_suppressions FOR SELECT TO authenticated USING (has_perm('social','view'));

-- This bridge accepts only a validated server-generated draft, never approval.
CREATE FUNCTION public.save_new_social_campaign_plan(
  p_actor uuid, p_request_id uuid, p_campaign jsonb, p_posts jsonb,
  p_event_version integer, p_schedules jsonb, p_event_snapshot jsonb,
  p_derived_ends_at timestamptz, p_suppressed jsonb
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE c_id uuid; v_event_id bigint := NULLIF(p_campaign->>'event_id','')::bigint;
  item jsonb; media jsonb; channel social_post_channel; intended timestamptz;
  urls text[]; alts text[]; tags text[]; expected_hash text;
  existing social_campaign_plan_requests%ROWTYPE; event_version integer;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' OR p_actor IS NULL
    OR public.has_permission_for_user(p_actor,'social','edit') IS NOT TRUE THEN
    RAISE EXCEPTION 'Permission denied: social.edit';
  END IF;
  IF p_request_id IS NULL OR jsonb_typeof(p_posts) IS DISTINCT FROM 'array'
    OR jsonb_array_length(p_posts) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'A draft must contain between 1 and 500 posts.';
  END IF;
  IF jsonb_typeof(p_suppressed) IS DISTINCT FROM 'array' OR jsonb_array_length(p_suppressed)>1000 THEN RAISE EXCEPTION 'Invalid suppressions.'; END IF;
  expected_hash := md5(jsonb_build_array(p_campaign,p_posts,p_event_version,p_schedules,p_suppressed)::text);
  PERFORM pg_advisory_xact_lock(hashtextextended(p_request_id::text,0));
  SELECT * INTO existing FROM social_campaign_plan_requests WHERE request_id=p_request_id;
  IF FOUND THEN
    IF existing.actor_id IS DISTINCT FROM p_actor OR existing.payload_hash IS DISTINCT FROM expected_hash THEN
      RAISE EXCEPTION 'Request ID already used for a different campaign.';
    END IF;
    RETURN existing.campaign_id;
  END IF;
  IF v_event_id IS NOT NULL THEN
    SELECT version INTO event_version FROM events WHERE id=v_event_id AND publication_status<>'archived' FOR SHARE;
    IF event_version IS DISTINCT FROM p_event_version THEN RAISE EXCEPTION 'Event changed. Refresh the preview.'; END IF;
    PERFORM id FROM event_schedules WHERE event_schedules.event_id=v_event_id FOR SHARE;
    IF (SELECT COALESCE(jsonb_agg(jsonb_build_array(id,version,cancelled) ORDER BY id),'[]'::jsonb)
        FROM event_schedules WHERE event_schedules.event_id=v_event_id) IS DISTINCT FROM p_schedules THEN
      RAISE EXCEPTION 'Event schedules changed. Refresh the preview.';
    END IF;
  END IF;
  INSERT INTO social_campaigns(name,description,event_id,starts_on,ends_on,derived_ends_at,
    default_channels,platform_defaults,default_assigned_to,generation_enabled,
    schedule_event_snapshot,current_event_snapshot,created_by)
  VALUES(p_campaign->>'name',COALESCE(p_campaign->>'description',''),v_event_id,
    CASE WHEN v_event_id IS NOT NULL THEN (now() AT TIME ZONE 'America/Toronto')::date ELSE NULLIF(p_campaign->>'starts_on','')::date END,
    CASE WHEN v_event_id IS NOT NULL THEN (p_derived_ends_at AT TIME ZONE 'America/Toronto')::date ELSE NULLIF(p_campaign->>'ends_on','')::date END,
    p_derived_ends_at,
    ARRAY(SELECT value::social_post_channel FROM jsonb_array_elements_text(p_campaign->'default_channels')),
    COALESCE(p_campaign->'platform_defaults','{}'::jsonb),NULLIF(p_campaign->>'default_assigned_to','')::uuid,
    false,COALESCE(p_event_snapshot,'{}'::jsonb),COALESCE(p_event_snapshot,'{}'::jsonb),p_actor)
  RETURNING id INTO c_id;
  FOR item IN SELECT value FROM jsonb_array_elements(p_posts) LOOP
    channel := (item->>'channel')::social_post_channel;
    intended := (item->>'planned_at')::timestamptz;
    IF intended IS NULL THEN RAISE EXCEPTION 'Post time is required.'; END IF;
    IF item->'source' <> 'null'::jsonb AND NOT EXISTS(
      SELECT 1 FROM event_schedules WHERE id=(item->'source'->>'schedule_id')::uuid AND event_schedules.event_id=v_event_id AND NOT cancelled
    ) THEN RAISE EXCEPTION 'Post source no longer belongs to this event.'; END IF;
    urls := '{}'; alts := '{}';
    FOR media IN SELECT value FROM jsonb_array_elements(item->'media_items') LOOP
      urls := array_append(urls,media->>'url'); alts := array_append(alts,media->>'alt_text');
    END LOOP;
    SELECT COALESCE(array_agg(value),'{}') INTO tags FROM jsonb_array_elements_text(item->'hashtags');
    INSERT INTO social_posts(campaign_id,title,caption,channel,schedule_platform,media_urls,media_alt_texts,hashtags,
      scheduled_date,planned_at,status,created_by,assigned_to,source_schedule_id,source_date,reminder_milestone,source_occurrence_at,plan_origin)
    VALUES(c_id,item->>'title',item->>'caption',channel,
      CASE WHEN channel::text LIKE 'instagram_%' THEN 'instagram'::social_schedule_platform WHEN channel='whatsapp' THEN 'whatsapp'::social_schedule_platform ELSE 'tiktok'::social_schedule_platform END,
      urls,alts,tags,(intended AT TIME ZONE 'America/Toronto')::date,intended,'draft',p_actor,
      NULLIF(p_campaign->>'default_assigned_to','')::uuid,
      NULLIF(item->'source'->>'schedule_id','')::uuid,NULLIF(item->'source'->>'source_date','')::date,
      item->'source'->>'milestone',NULLIF(item->'source'->>'occurrence_at','')::timestamptz,item->>'origin');
  END LOOP;
  FOR item IN SELECT value FROM jsonb_array_elements(p_suppressed) LOOP
    IF NOT EXISTS(SELECT 1 FROM event_schedules WHERE id=(item->>'schedule_id')::uuid AND event_schedules.event_id=v_event_id) THEN RAISE EXCEPTION 'Invalid suppression source.'; END IF;
    INSERT INTO social_campaign_suppressions(campaign_id,source_schedule_id,source_date,milestone,channel)
      VALUES(c_id,(item->>'schedule_id')::uuid,(item->>'source_date')::date,(item->>'milestone')::integer,(item->>'channel')::social_post_channel)
      ON CONFLICT DO NOTHING;
  END LOOP;
  INSERT INTO social_campaign_plan_requests VALUES(p_request_id,p_actor,expected_hash,c_id,now());
  INSERT INTO audit_logs(user_id,entity_type,entity_id,action,detail) VALUES(p_actor,'social_campaign',c_id::text,'create_draft_plan',jsonb_array_length(p_posts)::text||' posts');
  RETURN c_id;
END $$;
REVOKE ALL ON FUNCTION public.save_new_social_campaign_plan(uuid,uuid,jsonb,jsonb,integer,jsonb,jsonb,timestamptz,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.save_new_social_campaign_plan(uuid,uuid,jsonb,jsonb,integer,jsonb,jsonb,timestamptz,jsonb) TO service_role;

CREATE FUNCTION public.update_planned_social_draft(p_actor uuid,p_id uuid,p_version integer,p_post jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE old_post social_posts%ROWTYPE; item jsonb; urls text[] := '{}'; alts text[] := '{}'; tags text[];
  v_channel social_post_channel; intended timestamptz;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' OR public.has_permission_for_user(p_actor,'social','edit') IS NOT TRUE THEN
    RAISE EXCEPTION 'Permission denied: social.edit';
  END IF;
  SELECT * INTO old_post FROM social_posts WHERE id=p_id FOR UPDATE;
  IF old_post.id IS NULL OR old_post.version IS DISTINCT FROM p_version OR old_post.status<>'draft' OR old_post.planned_at IS NULL THEN
    RAISE EXCEPTION 'Draft changed. Reload before editing.';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM social_campaigns WHERE id=old_post.campaign_id AND status NOT IN ('archived','completed')) THEN
    RAISE EXCEPTION 'Campaign is no longer editable.';
  END IF;
  v_channel := (p_post->>'channel')::social_post_channel;
  intended := (p_post->>'planned_at')::timestamptz;
  IF intended IS NULL OR intended<=now() THEN RAISE EXCEPTION 'Choose a future publication time.'; END IF;
  IF old_post.source_schedule_id IS NOT NULL AND old_post.channel IS DISTINCT FROM v_channel THEN
    INSERT INTO social_campaign_suppressions(campaign_id,source_schedule_id,source_date,milestone,channel)
    VALUES(old_post.campaign_id,old_post.source_schedule_id,old_post.source_date,old_post.reminder_milestone::integer,old_post.channel)
    ON CONFLICT DO NOTHING;
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(p_post->'media_items') LOOP
    urls:=array_append(urls,item->>'url'); alts:=array_append(alts,item->>'alt_text');
  END LOOP;
  SELECT COALESCE(array_agg(value),'{}') INTO tags FROM jsonb_array_elements_text(p_post->'hashtags');
  UPDATE social_posts SET title=p_post->>'title',caption=p_post->>'caption',channel=v_channel,
    schedule_platform=CASE WHEN v_channel::text LIKE 'instagram_%' THEN 'instagram'::social_schedule_platform WHEN v_channel='whatsapp' THEN 'whatsapp'::social_schedule_platform ELSE 'tiktok'::social_schedule_platform END,
    media_urls=urls,media_alt_texts=alts,hashtags=tags,planned_at=intended,
    scheduled_date=(intended AT TIME ZONE 'America/Toronto')::date,
    plan_origin=CASE WHEN old_post.source_schedule_id IS NULL THEN 'manual' ELSE 'customized' END,
    version=version+1,updated_at=now() WHERE id=p_id;
  INSERT INTO audit_logs(user_id,entity_type,entity_id,action,detail) VALUES(p_actor,'social_post',p_id::text,'edit_draft_plan','Updated planned post');
END $$;
REVOKE ALL ON FUNCTION public.update_planned_social_draft(uuid,uuid,integer,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.update_planned_social_draft(uuid,uuid,integer,jsonb) TO service_role;
COMMIT;
