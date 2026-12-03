BEGIN;
CREATE FUNCTION public.claim_specific_social_post(p_id uuid)
RETURNS TABLE(delivery_id uuid,platform social_schedule_platform,channel social_post_channel,
 caption text,media_items jsonb,attempt_number smallint,idempotency_key text,external_id text,publisher_user_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_channel social_post_channel; v_id uuid;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'Service role required.'; END IF;
 SELECT p.channel INTO v_channel FROM social_posts p WHERE p.id=p_id;
 IF v_channel IS NULL OR NOT pg_try_advisory_xact_lock(1936675683,array_position(enum_range(NULL::social_post_channel),v_channel)) THEN RETURN; END IF;
 IF EXISTS(SELECT 1 FROM social_posts p WHERE p.channel=v_channel AND p.status='processing') THEN RETURN; END IF;
 SELECT p.id INTO v_id FROM social_posts p JOIN social_campaigns c ON c.id=p.campaign_id
 WHERE p.id=p_id AND p.status='scheduled' AND p.retryable AND p.next_attempt_at<=now() AND c.status='active' AND NOT c.needs_review AND NOT p.needs_review
   AND p.publication_consented_at IS NOT NULL AND p.attempt_count<3 AND has_permission_for_user(p.publisher_user_id,'social','publish')
   AND (p.channel<>'whatsapp' OR EXISTS(SELECT 1 FROM whatsapp_accounts w WHERE w.user_id=p.publisher_user_id))
   AND (c.event_id IS NULL OR EXISTS(SELECT 1 FROM events e WHERE e.id=c.event_id AND e.publication_status='published'))
 FOR UPDATE OF p,c SKIP LOCKED;
 IF v_id IS NULL THEN RETURN; END IF;
 RETURN QUERY WITH changed AS (
   UPDATE social_posts p SET status='processing',attempt_count=p.attempt_count+1,last_attempt_at=now(),next_attempt_at=NULL,
     provider_error=NULL,version=p.version+1,updated_at=now() WHERE p.id=v_id RETURNING p.*
 ) SELECT p.id,p.schedule_platform,p.channel,CASE WHEN p.channel IN ('instagram_feed','instagram_reel') THEN concat_ws(E'\n\n',NULLIF(btrim(p.caption),''),NULLIF((SELECT string_agg('#'||regexp_replace(t,'^#',''),' ') FROM unnest(p.hashtags) t),'')) ELSE p.caption END,
   COALESCE((SELECT jsonb_agg(jsonb_build_object('url',p.media_urls[i],'alt_text',p.media_alt_texts[i]) ORDER BY i) FROM generate_subscripts(p.media_urls,1) i),'[]'::jsonb),
   p.attempt_count,p.idempotency_key,p.external_id,p.publisher_user_id FROM changed p;
END $$;
REVOKE ALL ON FUNCTION public.claim_specific_social_post(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.claim_specific_social_post(uuid) TO service_role;

CREATE FUNCTION public.approve_and_post_now_campaign(
 p_actor uuid,p_email text,p_request_id uuid,p_campaign jsonb,p_posts jsonb,p_event_version integer,p_schedules jsonb,
 p_event_snapshot jsonb,p_derived_ends_at timestamptz,p_suppressed jsonb,p_now_posts jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE approval jsonb; post_result jsonb; results jsonb:='[]'::jsonb; item jsonb; v_id uuid;
 expected social_post_channel[]; provided social_post_channel[];
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' OR has_permission_for_user(p_actor,'social','edit') IS NOT TRUE
   OR has_permission_for_user(p_actor,'social','publish') IS NOT TRUE THEN RAISE EXCEPTION 'Permission denied.'; END IF;
 IF jsonb_typeof(p_now_posts) IS DISTINCT FROM 'array' OR jsonb_array_length(p_now_posts) NOT BETWEEN 1 AND 5 THEN RAISE EXCEPTION 'Select at least one channel to post now.'; END IF;
 SELECT array_agg(value::social_post_channel ORDER BY value) INTO expected FROM jsonb_array_elements_text(p_campaign->'default_channels');
 SELECT array_agg((value->>'channel')::social_post_channel ORDER BY value->>'channel') INTO provided FROM jsonb_array_elements(p_now_posts);
 IF expected IS DISTINCT FROM provided OR (SELECT count(DISTINCT value->>'channel') FROM jsonb_array_elements(p_now_posts))<>jsonb_array_length(p_now_posts) THEN RAISE EXCEPTION 'A post is required for each selected channel.'; END IF;
 approval:=approve_new_social_campaign_plan(p_actor,p_email,p_request_id,p_campaign,p_posts,p_event_version,p_schedules,p_event_snapshot,p_derived_ends_at,p_suppressed);
 v_id:=(approval->>'id')::uuid;
 FOR item IN SELECT value FROM jsonb_array_elements(p_now_posts) ORDER BY CASE value->>'channel' WHEN 'instagram_feed' THEN 1 WHEN 'instagram_story' THEN 2 WHEN 'instagram_reel' THEN 3 ELSE 4 END LOOP
   post_result:=create_exact_social_post(p_actor,p_email,(item->>'request_id')::uuid,v_id,item-'request_id',true,true);
   results:=results||jsonb_build_array(post_result);
 END LOOP;
 RETURN jsonb_build_object('id',v_id,'adjusted',approval->'adjusted','posts',results);
END $$;
REVOKE ALL ON FUNCTION public.approve_and_post_now_campaign(uuid,text,uuid,jsonb,jsonb,integer,jsonb,jsonb,timestamptz,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.approve_and_post_now_campaign(uuid,text,uuid,jsonb,jsonb,integer,jsonb,jsonb,timestamptz,jsonb,jsonb) TO service_role;
COMMIT;
