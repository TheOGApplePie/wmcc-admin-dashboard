BEGIN;
CREATE OR REPLACE FUNCTION public.social_cancellation_is_valid(p_campaign_id uuid,p_request_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT EXISTS(SELECT 1 FROM social_campaigns c JOIN event_mutation_requests r ON r.request_id=p_request_id
   JOIN events e ON e.id=c.event_id WHERE c.id=p_campaign_id AND (r.payload->>'event_id')::bigint=c.event_id AND (
     (r.operation='status' AND r.payload->>'status'='archived' AND e.publication_status='archived')
     OR (r.operation='exception' AND r.payload->>'action'='cancel' AND EXISTS(SELECT 1 FROM event_schedule_exceptions x
       WHERE x.source_schedule_id=(r.payload->>'id')::uuid AND x.excluded_date=(r.payload->>'original_date')::date AND x.replacement_schedule_id IS NULL))
     OR (r.operation='remove_schedule' AND NOT COALESCE((r.payload->>'restore_original')::boolean,false)
       AND NOT EXISTS(SELECT 1 FROM event_schedules s WHERE s.id=(r.payload->>'id')::uuid AND s.event_id=c.event_id))
   ))
$$;
REVOKE ALL ON FUNCTION public.social_cancellation_is_valid(uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.social_cancellation_is_valid(uuid,uuid) TO service_role;
CREATE OR REPLACE FUNCTION public.hold_unauthorized_due_social_posts(p_limit integer DEFAULT 100)
RETURNS TABLE(delivery_id uuid,platform social_schedule_platform,attempt_number smallint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'Service role required.'; END IF;
 RETURN QUERY WITH invalid AS (
   SELECT p.id FROM social_posts p JOIN social_campaigns c ON c.id=p.campaign_id
   WHERE p.status='scheduled' AND p.retryable AND p.next_attempt_at<=now() AND (c.status='active' OR p.post_kind='cancellation')
     AND (public.has_permission_for_user(p.publisher_user_id,'social','publish') IS NOT TRUE
       OR (p.channel='whatsapp' AND NOT EXISTS(SELECT 1 FROM whatsapp_accounts w WHERE w.user_id=p.publisher_user_id))
       OR (p.post_kind='cancellation' AND NOT social_cancellation_is_valid(c.id,p.cancellation_request_id)))
   ORDER BY p.next_attempt_at,p.id FOR UPDATE OF p SKIP LOCKED LIMIT greatest(1,least(coalesce(p_limit,100),100))
 ), held AS (
   UPDATE social_posts p SET status='draft',planned_at=COALESCE(p.planned_at,p.scheduled_at),scheduled_at=NULL,next_attempt_at=NULL,
     publication_consented_at=NULL,publication_consented_by=NULL,needs_review=true,
     review_reason=CASE WHEN p.post_kind='cancellation' AND NOT social_cancellation_is_valid(p.campaign_id,p.cancellation_request_id)
       THEN 'The cancellation is no longer current. Review this post.' ELSE 'The publishing administrator is no longer authorized or needs to reconnect WhatsApp.' END
   FROM invalid WHERE p.id=invalid.id RETURNING p.id,p.schedule_platform,p.attempt_count
 ) SELECT held.id,held.schedule_platform,held.attempt_count FROM held;
END $$;
CREATE OR REPLACE FUNCTION public.claim_social_posts(p_limit integer DEFAULT 20)
RETURNS TABLE(delivery_id uuid,platform public.social_schedule_platform,channel public.social_post_channel,
 caption text,media_items jsonb,attempt_number smallint,idempotency_key text,external_id text,publisher_user_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE
 v_channel public.social_post_channel;
 v_id uuid;
 v_claimed integer := 0;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'Service role required.'; END IF;
 -- Transaction locks protect the check and claim; processing rows protect the slot after commit.
 FOR v_channel IN SELECT unnest(enum_range(NULL::public.social_post_channel)) LOOP
   EXIT WHEN v_claimed >= greatest(1,least(coalesce(p_limit,20),100));
   IF NOT pg_try_advisory_xact_lock(1936675683, array_position(enum_range(NULL::public.social_post_channel), v_channel)) THEN CONTINUE; END IF;
   IF EXISTS (SELECT 1 FROM public.social_posts p WHERE p.channel=v_channel AND p.status='processing') THEN CONTINUE; END IF;
   SELECT p.id INTO v_id FROM public.social_posts p JOIN public.social_campaigns c ON c.id=p.campaign_id
   WHERE p.channel=v_channel AND p.status IN ('scheduled','failed','provider_processing') AND p.retryable AND p.next_attempt_at<=now()
    AND (p.status='provider_processing' OR (NOT p.needs_review AND p.publication_consented_at IS NOT NULL AND p.attempt_count<3
      AND public.has_permission_for_user(p.publisher_user_id,'social','publish')
      AND (p.channel<>'whatsapp' OR EXISTS(SELECT 1 FROM public.whatsapp_accounts w WHERE w.user_id=p.publisher_user_id))
      AND ((p.post_kind='normal' AND c.status='active' AND NOT c.needs_review AND (c.event_id IS NULL OR EXISTS(SELECT 1 FROM public.events e WHERE e.id=c.event_id AND e.publication_status='published')))
        OR (p.post_kind='cancellation' AND social_cancellation_is_valid(c.id,p.cancellation_request_id)))))
   ORDER BY p.next_attempt_at,p.created_at,p.id FOR UPDATE OF p,c SKIP LOCKED LIMIT 1;
   IF v_id IS NULL THEN CONTINUE; END IF;
   RETURN QUERY WITH changed AS (
     UPDATE public.social_posts p SET status='processing',attempt_count=p.attempt_count+CASE WHEN p.status='provider_processing' THEN 0 ELSE 1 END,
       last_attempt_at=now(),next_attempt_at=NULL,provider_error=NULL,version=p.version+1,updated_at=now()
     WHERE p.id=v_id RETURNING p.*
   ) SELECT p.id,p.schedule_platform,p.channel,CASE WHEN p.channel IN ('instagram_feed','instagram_reel') THEN concat_ws(E'\n\n',NULLIF(btrim(p.caption),''),NULLIF((SELECT string_agg('#'||regexp_replace(t,'^#',''),' ') FROM unnest(p.hashtags) t),'')) ELSE p.caption END,
     COALESCE((SELECT jsonb_agg(jsonb_build_object('url',p.media_urls[i],'alt_text',p.media_alt_texts[i]) ORDER BY i)
       FROM generate_subscripts(p.media_urls,1) i),'[]'::jsonb),p.attempt_count,p.idempotency_key,p.external_id,p.publisher_user_id FROM changed p;
   v_claimed := v_claimed + 1;
 END LOOP;
END $$;
CREATE OR REPLACE FUNCTION public.claim_specific_social_post(p_id uuid)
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
 WHERE p.id=p_id AND p.status='scheduled' AND p.retryable AND p.next_attempt_at<=now() AND NOT p.needs_review
   AND p.publication_consented_at IS NOT NULL AND p.attempt_count<3 AND has_permission_for_user(p.publisher_user_id,'social','publish')
   AND (p.channel<>'whatsapp' OR EXISTS(SELECT 1 FROM whatsapp_accounts w WHERE w.user_id=p.publisher_user_id))
   AND ((p.post_kind='normal' AND c.status='active' AND NOT c.needs_review AND (c.event_id IS NULL OR EXISTS(SELECT 1 FROM events e WHERE e.id=c.event_id AND e.publication_status='published')))
     OR (p.post_kind='cancellation' AND social_cancellation_is_valid(c.id,p.cancellation_request_id)))
 FOR UPDATE OF p,c SKIP LOCKED;
 IF v_id IS NULL THEN RETURN; END IF;
 RETURN QUERY WITH changed AS (
   UPDATE social_posts p SET status='processing',attempt_count=p.attempt_count+1,last_attempt_at=now(),next_attempt_at=NULL,
     provider_error=NULL,version=p.version+1,updated_at=now() WHERE p.id=v_id RETURNING p.*
 ) SELECT p.id,p.schedule_platform,p.channel,CASE WHEN p.channel IN ('instagram_feed','instagram_reel') THEN concat_ws(E'\n\n',NULLIF(btrim(p.caption),''),NULLIF((SELECT string_agg('#'||regexp_replace(t,'^#',''),' ') FROM unnest(p.hashtags) t),'')) ELSE p.caption END,
   COALESCE((SELECT jsonb_agg(jsonb_build_object('url',p.media_urls[i],'alt_text',p.media_alt_texts[i]) ORDER BY i) FROM generate_subscripts(p.media_urls,1) i),'[]'::jsonb),
   p.attempt_count,p.idempotency_key,p.external_id,p.publisher_user_id FROM changed p;
END $$;
REVOKE ALL ON FUNCTION public.hold_unauthorized_due_social_posts(integer),public.claim_social_posts(integer),public.claim_specific_social_post(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.hold_unauthorized_due_social_posts(integer),public.claim_social_posts(integer),public.claim_specific_social_post(uuid) TO service_role;
COMMIT;
