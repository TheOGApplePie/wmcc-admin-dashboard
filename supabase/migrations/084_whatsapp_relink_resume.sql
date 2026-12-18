BEGIN;

CREATE OR REPLACE FUNCTION public.complete_social_delivery_attempt(
  p_delivery_id uuid,
  p_success boolean,
  p_provider_post_id text DEFAULT NULL,
  p_external_url text DEFAULT NULL,
  p_error text DEFAULT NULL,
  p_retryable boolean DEFAULT true
)
RETURNS public.social_post_status
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE delivery social_posts%ROWTYPE; outcome social_post_status;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'Service role required.'; END IF;
  SELECT * INTO delivery FROM social_posts WHERE id=p_delivery_id FOR UPDATE;
  IF NOT FOUND OR delivery.status<>'processing' THEN RAISE EXCEPTION 'Delivery is not processing.'; END IF;
  IF p_success THEN
    outcome:='sent';
    UPDATE social_posts SET status=outcome,sent_at=now(),sent_by=NULL,
      external_id=p_provider_post_id,external_url=p_external_url,
      provider_error=NULL,retryable=false,next_attempt_at=NULL
    WHERE id=p_delivery_id;
  ELSE
    outcome:='failed';
    UPDATE social_posts SET status=outcome,external_id=COALESCE(p_provider_post_id,external_id),
      provider_error=LEFT(COALESCE(p_error,'Unknown provider failure.'),2000),
      retryable=p_retryable AND attempt_count<3,
      next_attempt_at=CASE
        WHEN NOT p_retryable OR attempt_count>=3 THEN NULL
        WHEN channel='whatsapp' AND attempt_count=1 THEN now()+interval '1 minute'
        WHEN channel='whatsapp' THEN now()+interval '5 minutes'
        ELSE now()
      END
    WHERE id=p_delivery_id;
  END IF;
  RETURN outcome;
END $$;

-- A relink failure occurs before submission. Keep that hold when the campaign resumes.
CREATE OR REPLACE FUNCTION public.hold_overdue_social_posts_on_resume()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF OLD.status='paused' AND NEW.status='active' THEN
   UPDATE public.social_posts SET
     status=CASE WHEN status='scheduled' THEN 'draft'::public.social_post_status ELSE status END,
     scheduled_at=CASE WHEN status='scheduled' THEN NULL ELSE scheduled_at END,
     next_attempt_at=NULL,
     publication_consented_at=CASE WHEN status='scheduled' THEN NULL ELSE publication_consented_at END,
     publication_consented_by=CASE WHEN status='scheduled' THEN NULL ELSE publication_consented_by END,
     reconciliation_required=(status='failed'),
     retryable=CASE WHEN status='failed' THEN false ELSE retryable END,
     needs_review=true,
     review_reason=CASE WHEN status='failed' THEN 'Confirm the provider outcome before retrying.' ELSE 'This post became overdue while the campaign was paused. Review before rescheduling.' END
   WHERE campaign_id=NEW.id AND status IN ('scheduled','failed') AND scheduled_at<=now()
     AND NOT (channel='whatsapp' AND provider_error IS NOT DISTINCT FROM 'WHATSAPP_RELINK_REQUIRED');
 END IF;
 RETURN NEW;
END $$;

CREATE FUNCTION public.resume_whatsapp_post_after_relink(p_id uuid, p_version integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  post public.social_posts%ROWTYPE;
  campaign public.social_campaigns%ROWTYPE;
  candidate timestamptz;
BEGIN
  IF public.has_perm('social','publish') IS NOT TRUE THEN
    RAISE EXCEPTION 'Permission denied: social.publish' USING ERRCODE='42501';
  END IF;
  SELECT * INTO campaign FROM public.social_campaigns
  WHERE id=(SELECT campaign_id FROM public.social_posts WHERE id=p_id) FOR UPDATE;
  SELECT * INTO post FROM public.social_posts WHERE id=p_id FOR UPDATE;
  IF post.id IS NULL OR post.version IS DISTINCT FROM p_version THEN
    RAISE EXCEPTION 'Post changed. Reload and try again.' USING ERRCODE='40001';
  END IF;
  IF post.channel<>'whatsapp' OR post.status<>'failed' OR post.retryable
    OR post.next_attempt_at IS NOT NULL OR post.reconciliation_required OR post.external_id IS NOT NULL
    OR post.provider_error IS DISTINCT FROM 'WHATSAPP_RELINK_REQUIRED' THEN
    RAISE EXCEPTION 'This post is not held for WhatsApp relinking.' USING ERRCODE='22023';
  END IF;
  IF public.has_permission_for_user(post.publisher_user_id,'social','publish') IS NOT TRUE
    OR NOT EXISTS (SELECT 1 FROM public.whatsapp_accounts WHERE user_id=post.publisher_user_id) THEN
    RAISE EXCEPTION 'The recorded publisher must be authorized and have a linked WhatsApp account.' USING ERRCODE='42501';
  END IF;
  IF post.publication_consented_at IS NULL OR post.needs_review
    OR (post.post_kind='normal' AND (campaign.status<>'active' OR campaign.needs_review
      OR (campaign.event_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.events WHERE id=campaign.event_id AND publication_status='published'
      ))))
    OR (post.post_kind='cancellation' AND NOT public.social_cancellation_is_valid(campaign.id,post.cancellation_request_id)) THEN
    RAISE EXCEPTION 'Review this post and its campaign before resuming publication.' USING ERRCODE='22023';
  END IF;

  -- Requeue as an ordinary failed-post retry so the original publisher and approval remain in place.
  PERFORM pg_advisory_xact_lock(hashtextextended('social-exact:'||post.schedule_platform::text,0));
  candidate:=now();
  WHILE EXISTS (
    SELECT 1 FROM public.social_posts p
    WHERE p.id<>post.id AND p.schedule_platform=post.schedule_platform
      AND p.status IN ('proposed','scheduled','due','processing','provider_processing','sent')
      AND COALESCE(p.scheduled_at,p.planned_at,public.social_slot_scheduled_at(p.scheduled_date,p.time_slot))=candidate
  ) LOOP
    candidate:=candidate+interval '10 minutes';
  END LOOP;
  UPDATE public.social_posts SET retryable=true,next_attempt_at=candidate,attempt_count=0,
    provider_error=NULL,scheduled_at=candidate,planned_at=candidate,time_slot=NULL,
    scheduled_date=(candidate AT TIME ZONE 'America/Toronto')::date
  WHERE id=post.id;

  INSERT INTO public.audit_logs(user_id,entity_type,entity_id,action,detail)
  VALUES(auth.uid(),'social_post',post.id::text,'resume_whatsapp_after_relink',
    jsonb_build_object('publisher_user_id',post.publisher_user_id,'previous_attempts',post.attempt_count)::text);
END $$;

REVOKE ALL ON FUNCTION public.resume_whatsapp_post_after_relink(uuid,integer) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.resume_whatsapp_post_after_relink(uuid,integer) TO authenticated;
COMMIT;
