BEGIN;
ALTER TABLE public.social_posts ADD COLUMN post_kind text NOT NULL DEFAULT 'normal' CHECK (post_kind IN ('normal','cancellation'));
ALTER TABLE public.social_posts ADD COLUMN cancellation_request_id uuid REFERENCES public.event_mutation_requests(request_id) ON DELETE RESTRICT;
ALTER TABLE public.social_posts ADD CONSTRAINT social_cancellation_context_check CHECK ((post_kind='normal' AND cancellation_request_id IS NULL) OR (post_kind='cancellation' AND cancellation_request_id IS NOT NULL));
CREATE FUNCTION public.social_cancellation_is_valid(p_campaign_id uuid,p_request_id uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=public AS $$ SELECT false $$;
CREATE TABLE public.social_exact_post_requests(request_id uuid PRIMARY KEY,actor_id uuid NOT NULL REFERENCES auth.users(id),payload_hash text NOT NULL,
  post_id uuid REFERENCES public.social_posts(id) ON DELETE SET NULL,adjusted boolean NOT NULL,scheduled_at timestamptz NOT NULL);
ALTER TABLE public.social_exact_post_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.social_exact_post_requests FROM PUBLIC,anon,authenticated;
CREATE OR REPLACE FUNCTION public.update_planned_social_draft(p_actor uuid,p_id uuid,p_version integer,p_post jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE old_post social_posts%ROWTYPE; c social_campaigns%ROWTYPE; item jsonb; urls text[] := '{}'; alts text[] := '{}'; tags text[];
  v_channel social_post_channel; intended timestamptz; pending boolean; platform social_schedule_platform;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR public.has_permission_for_user(p_actor,'social','edit') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied: social.edit'; END IF;
 SELECT * INTO c FROM social_campaigns WHERE id=(SELECT campaign_id FROM social_posts WHERE id=p_id) FOR UPDATE;
 SELECT * INTO old_post FROM social_posts WHERE id=p_id FOR UPDATE;
 pending:=public.social_campaign_approval_pending(c.id) OR public.social_post_approval_pending(p_id);
 IF pending AND public.has_permission_for_user(p_actor,'social','publish') IS NOT TRUE THEN RAISE EXCEPTION 'This campaign is awaiting approval. Ask a publisher to request revisions before editing.'; END IF;
 IF old_post.id IS NULL OR old_post.version IS DISTINCT FROM p_version OR c.status IN ('archived','completed')
   OR old_post.status NOT IN ('draft','proposed','scheduled','failed') OR old_post.reconciliation_required OR old_post.provider_processing_started_at IS NOT NULL
   OR (old_post.status='failed' AND (old_post.retryable OR old_post.next_attempt_at IS NOT NULL OR old_post.external_id IS NOT NULL)) THEN
   RAISE EXCEPTION 'Post changed or cannot be edited. Reload before saving.';
 END IF;
 v_channel:=(p_post->>'channel')::social_post_channel; intended:=(p_post->>'planned_at')::timestamptz;
 IF intended IS NULL OR intended<=now() THEN RAISE EXCEPTION 'Choose a future publication time.'; END IF;
 IF pending THEN
   platform:=CASE WHEN v_channel::text LIKE 'instagram_%' THEN 'instagram'::social_schedule_platform WHEN v_channel='whatsapp' THEN 'whatsapp'::social_schedule_platform ELSE 'tiktok'::social_schedule_platform END;
   PERFORM pg_advisory_xact_lock(hashtextextended('social-exact:'||platform::text,0));
   WHILE EXISTS(SELECT 1 FROM social_posts p WHERE p.id<>p_id AND p.schedule_platform=platform AND p.status IN ('proposed','scheduled','due','processing','provider_processing','sent')
     AND COALESCE(p.scheduled_at,p.planned_at,social_slot_scheduled_at(p.scheduled_date,p.time_slot))=intended) LOOP intended:=intended+interval '10 minutes'; END LOOP;
 END IF;
 IF c.event_id IS NOT NULL AND (intended AT TIME ZONE 'America/Toronto')::date<c.starts_on THEN RAISE EXCEPTION 'Post is before the campaign start.'; END IF;
 IF old_post.source_schedule_id IS NOT NULL AND old_post.channel IS DISTINCT FROM v_channel AND old_post.reminder_milestone ~ '^(28|21|14|10|7|4|2|0|two_weeks|ten_days|one_week|four_days|two_days|event_day)$' THEN
   INSERT INTO social_campaign_suppressions(campaign_id,source_schedule_id,source_date,milestone,channel)
   VALUES(old_post.campaign_id,old_post.source_schedule_id,old_post.source_date,CASE old_post.reminder_milestone WHEN 'two_weeks' THEN 14 WHEN 'ten_days' THEN 10 WHEN 'one_week' THEN 7 WHEN 'four_days' THEN 4 WHEN 'two_days' THEN 2 WHEN 'event_day' THEN 0 ELSE old_post.reminder_milestone::integer END,old_post.channel) ON CONFLICT DO NOTHING;
 END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(p_post->'media_items') LOOP urls:=array_append(urls,item->>'url'); alts:=array_append(alts,item->>'alt_text'); END LOOP;
 SELECT COALESCE(array_agg(value),'{}') INTO tags FROM jsonb_array_elements_text(p_post->'hashtags');
 UPDATE social_posts SET title=p_post->>'title',caption=p_post->>'caption',channel=v_channel,
   schedule_platform=CASE WHEN v_channel::text LIKE 'instagram_%' THEN 'instagram'::social_schedule_platform WHEN v_channel='whatsapp' THEN 'whatsapp'::social_schedule_platform ELSE 'tiktok'::social_schedule_platform END,
   media_urls=urls,media_alt_texts=alts,hashtags=tags,planned_at=intended,scheduled_at=NULL,time_slot=NULL,status=CASE WHEN pending THEN 'proposed'::social_post_status ELSE 'draft'::social_post_status END,
   scheduled_date=(intended AT TIME ZONE 'America/Toronto')::date,next_attempt_at=NULL,publication_consented_at=NULL,publication_consented_by=NULL,
   plan_origin=CASE WHEN old_post.source_schedule_id IS NULL THEN 'manual' ELSE 'customized' END,
   version=version+1,updated_at=now() WHERE id=p_id;
 INSERT INTO audit_logs(user_id,entity_type,entity_id,action,detail) VALUES(p_actor,'social_post',p_id::text,'edit_draft_plan','Updated planned post; approval revoked.');
END $$;

CREATE FUNCTION public.approve_exact_social_post(p_actor uuid,p_email text,p_id uuid,p_version integer,p_post jsonb,p_now boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE post social_posts%ROWTYPE; c social_campaigns%ROWTYPE; candidate timestamptz;
 old_claims text:=current_setting('request.jwt.claims',true); old_sub text:=current_setting('request.jwt.claim.sub',true); old_role text:=current_setting('request.jwt.claim.role',true);
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR has_permission_for_user(p_actor,'social','edit') IS NOT TRUE
   OR has_permission_for_user(p_actor,'social','publish') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied: social.edit and social.publish'; END IF;
 IF p_now THEN p_post:=jsonb_set(p_post,'{planned_at}',to_jsonb(now()+interval '5 seconds')); END IF;
 PERFORM update_planned_social_draft(p_actor,p_id,p_version,p_post);
 SELECT * INTO post FROM social_posts WHERE id=p_id FOR UPDATE;
 SELECT * INTO c FROM social_campaigns WHERE id=post.campaign_id FOR UPDATE;
 IF post.post_kind='cancellation' AND NOT social_cancellation_is_valid(c.id,post.cancellation_request_id) THEN RAISE EXCEPTION 'This cancellation is no longer valid.'; END IF;
 IF post.post_kind<>'cancellation' AND (c.status<>'active' OR c.needs_review OR (c.event_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM events WHERE id=c.event_id AND publication_status='published'))) THEN RAISE EXCEPTION 'Activate and review the campaign before approving posts.'; END IF;
 IF (post.channel<>'instagram_story' AND btrim(post.caption)='') OR (post.channel<>'whatsapp' AND cardinality(post.media_urls)=0)
   OR (post.channel='instagram_feed' AND EXISTS(SELECT 1 FROM unnest(post.media_alt_texts) a WHERE btrim(a)='')) THEN RAISE EXCEPTION 'Post content is incomplete.'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('social-exact:'||post.schedule_platform::text,0));
 candidate:=CASE WHEN p_now THEN now() ELSE post.planned_at END;
 WHILE EXISTS(SELECT 1 FROM social_posts p WHERE p.id<>post.id AND p.schedule_platform=post.schedule_platform
   AND p.status IN ('proposed','scheduled','due','processing','provider_processing','sent')
   AND COALESCE(p.scheduled_at,p.planned_at,social_slot_scheduled_at(p.scheduled_date,p.time_slot))=candidate) LOOP candidate:=candidate+interval '10 minutes'; END LOOP;
 PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',p_actor::text,'role','authenticated','email',p_email)::text,true);
 PERFORM set_config('request.jwt.claim.sub',p_actor::text,true); PERFORM set_config('request.jwt.claim.role','authenticated',true);
 UPDATE social_posts SET status='scheduled',scheduled_at=candidate,planned_at=candidate,scheduled_date=(candidate AT TIME ZONE 'America/Toronto')::date,
   next_attempt_at=candidate,publication_consented_at=now(),publication_consented_by=p_actor,publisher_user_id=p_actor,
   needs_review=false,review_reason=NULL,attempt_count=0,retryable=true,provider_error=NULL,external_id=NULL,version=version+1,updated_at=now() WHERE id=post.id;
 INSERT INTO audit_logs(user_id,entity_type,entity_id,action,detail) VALUES(p_actor,'social_post',post.id::text,'approve_exact','Scheduled at '||candidate::text);
 PERFORM set_config('request.jwt.claims',COALESCE(old_claims,''),true); PERFORM set_config('request.jwt.claim.sub',COALESCE(old_sub,''),true); PERFORM set_config('request.jwt.claim.role',COALESCE(old_role,''),true);
 RETURN jsonb_build_object('id',post.id,'adjusted',CASE WHEN p_now THEN candidate<>now() ELSE candidate<>(p_post->>'planned_at')::timestamptz END,'scheduled_at',candidate);
END $$;
REVOKE ALL ON FUNCTION public.approve_exact_social_post(uuid,text,uuid,integer,jsonb,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.approve_exact_social_post(uuid,text,uuid,integer,jsonb,boolean) TO service_role;

CREATE FUNCTION public.create_exact_social_post(p_actor uuid,p_email text,p_request_id uuid,p_campaign_id uuid,p_post jsonb,p_approve boolean,p_now boolean DEFAULT false,p_cancel_request uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE c social_campaigns%ROWTYPE; post_id uuid; channel social_post_channel; intended timestamptz; item jsonb; urls text[]:='{}'; alts text[]:='{}'; tags text[];
  existing social_exact_post_requests%ROWTYPE; payload_hash text; outcome jsonb;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR has_permission_for_user(p_actor,'social','edit') IS NOT TRUE
   OR (p_approve AND has_permission_for_user(p_actor,'social','publish') IS NOT TRUE) THEN RAISE EXCEPTION 'Permission denied.'; END IF;
 IF p_request_id IS NULL THEN RAISE EXCEPTION 'Request ID is required.'; END IF;
 IF p_now AND NOT p_approve THEN RAISE EXCEPTION 'Posting now requires approval.'; END IF;
 payload_hash:=md5(jsonb_build_array(p_campaign_id,p_post,p_approve,p_now,p_cancel_request)::text);
 PERFORM pg_advisory_xact_lock(hashtextextended(p_request_id::text,0));
 SELECT * INTO existing FROM social_exact_post_requests WHERE request_id=p_request_id;
 IF FOUND THEN
   IF existing.actor_id IS DISTINCT FROM p_actor OR existing.payload_hash IS DISTINCT FROM payload_hash THEN RAISE EXCEPTION 'Request ID already used for a different post.'; END IF;
   IF existing.post_id IS NULL THEN RAISE EXCEPTION 'The post from this request was removed.'; END IF;
   RETURN jsonb_build_object('id',existing.post_id,'adjusted',existing.adjusted,'scheduled_at',existing.scheduled_at);
 END IF;
 SELECT * INTO c FROM social_campaigns WHERE id=p_campaign_id FOR UPDATE;
 IF c.id IS NULL OR c.status IN ('archived','completed') THEN RAISE EXCEPTION 'Campaign is not editable.'; END IF;
 IF public.social_campaign_approval_pending(c.id) THEN RAISE EXCEPTION 'Request revisions before adding posts to a submitted campaign.'; END IF;
 IF p_cancel_request IS NOT NULL AND NOT social_cancellation_is_valid(c.id,p_cancel_request) THEN RAISE EXCEPTION 'Cancellation context is invalid or no longer current.'; END IF;
 channel:=(p_post->>'channel')::social_post_channel; intended:=CASE WHEN p_now THEN now()+interval '5 seconds' ELSE (p_post->>'planned_at')::timestamptz END;
 IF intended IS NULL OR intended<=now() THEN RAISE EXCEPTION 'Choose a future publication time.'; END IF;
 IF c.event_id IS NOT NULL AND (intended AT TIME ZONE 'America/Toronto')::date<c.starts_on THEN RAISE EXCEPTION 'Post is before the campaign start.'; END IF;
 FOR item IN SELECT value FROM jsonb_array_elements(p_post->'media_items') LOOP urls:=array_append(urls,item->>'url'); alts:=array_append(alts,item->>'alt_text'); END LOOP;
 SELECT COALESCE(array_agg(value),'{}') INTO tags FROM jsonb_array_elements_text(p_post->'hashtags');
 INSERT INTO social_posts(campaign_id,title,caption,channel,schedule_platform,media_urls,media_alt_texts,hashtags,scheduled_date,planned_at,status,created_by,assigned_to,plan_origin,post_kind,cancellation_request_id)
 VALUES(c.id,p_post->>'title',p_post->>'caption',channel,CASE WHEN channel::text LIKE 'instagram_%' THEN 'instagram'::social_schedule_platform WHEN channel='whatsapp' THEN 'whatsapp'::social_schedule_platform ELSE 'tiktok'::social_schedule_platform END,
   urls,alts,tags,(intended AT TIME ZONE 'America/Toronto')::date,intended,'draft',p_actor,c.default_assigned_to,'manual',CASE WHEN p_cancel_request IS NULL THEN 'normal' ELSE 'cancellation' END,p_cancel_request) RETURNING id INTO post_id;
 IF p_approve THEN outcome:=approve_exact_social_post(p_actor,p_email,post_id,1,p_post,p_now);
 ELSE
   INSERT INTO audit_logs(user_id,entity_type,entity_id,action,detail) VALUES(p_actor,'social_post',post_id::text,'create_draft','Created exact-time draft.');
   outcome:=jsonb_build_object('id',post_id,'adjusted',false,'scheduled_at',intended);
 END IF;
 INSERT INTO social_exact_post_requests VALUES(p_request_id,p_actor,payload_hash,post_id,(outcome->>'adjusted')::boolean,(outcome->>'scheduled_at')::timestamptz);
 RETURN outcome;
END $$;
REVOKE ALL ON FUNCTION public.create_exact_social_post(uuid,text,uuid,uuid,jsonb,boolean,boolean,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.create_exact_social_post(uuid,text,uuid,uuid,jsonb,boolean,boolean,uuid) TO service_role;

CREATE FUNCTION public.bulk_approve_exact_social_posts(p_actor uuid,p_email text,p_posts jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE item record; outcome jsonb; changed integer:=0; adjusted integer:=0;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR has_permission_for_user(p_actor,'social','edit') IS NOT TRUE
   OR has_permission_for_user(p_actor,'social','publish') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied.'; END IF;
 IF jsonb_typeof(p_posts) IS DISTINCT FROM 'array' OR jsonb_array_length(p_posts) NOT BETWEEN 1 AND 100
   OR (SELECT count(DISTINCT value->>'id') FROM jsonb_array_elements(p_posts))<>jsonb_array_length(p_posts) THEN RAISE EXCEPTION 'Select between 1 and 100 unique posts.'; END IF;
 IF (SELECT count(*) FROM social_posts p JOIN jsonb_to_recordset(p_posts) x(id uuid,version integer,post jsonb) ON p.id=x.id AND p.version=x.version)<>jsonb_array_length(p_posts) THEN RAISE EXCEPTION 'A selected post changed.'; END IF;
 FOR item IN SELECT x.id,x.version,x.post FROM jsonb_to_recordset(p_posts) x(id uuid,version integer,post jsonb)
   JOIN social_posts p ON p.id=x.id ORDER BY p.campaign_id,p.id LOOP
   outcome:=approve_exact_social_post(p_actor,p_email,item.id,item.version,item.post,false);
   changed:=changed+1; IF (outcome->>'adjusted')::boolean THEN adjusted:=adjusted+1; END IF;
 END LOOP;
 RETURN jsonb_build_object('count',changed,'adjusted',adjusted);
END $$;
REVOKE ALL ON FUNCTION public.bulk_approve_exact_social_posts(uuid,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.bulk_approve_exact_social_posts(uuid,text,jsonb) TO service_role;
COMMIT;
