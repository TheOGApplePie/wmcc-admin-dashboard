-- Keep legacy post RPC callers on the same exact-time capacity rules.
BEGIN;
CREATE OR REPLACE FUNCTION save_social_post(
 p_id uuid,p_version integer,p_campaign_id uuid,p_title text,p_caption text,
 p_media_urls text[],p_media_alt_texts text[],p_hashtags text[],
 p_channel social_post_channel,p_mode text,p_scheduled_date date,p_time_slot time_slot
) RETURNS social_posts LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE c social_campaigns%ROWTYPE; old_post social_posts%ROWTYPE; result social_posts%ROWTYPE; due_at timestamptz; proposed_at timestamptz; v_platform social_schedule_platform;
BEGIN
 IF NOT has_perm('social','edit') THEN RAISE EXCEPTION 'Permission denied: social.edit'; END IF;
 IF p_mode IS NULL OR p_mode NOT IN ('draft','scheduled') THEN RAISE EXCEPTION 'Invalid post mode.'; END IF;
 SELECT * INTO c FROM social_campaigns WHERE id=p_campaign_id FOR UPDATE;
 IF c.id IS NULL OR c.status IN ('archived','completed') THEN RAISE EXCEPTION 'Select an editable campaign.'; END IF;
 IF public.social_campaign_approval_pending(c.id) THEN RAISE EXCEPTION 'Use the campaign review editor or request revisions before changing submitted posts.'; END IF;
 IF p_id IS NOT NULL THEN
   SELECT * INTO old_post FROM social_posts WHERE id=p_id AND campaign_id=c.id FOR UPDATE;
   IF old_post.id IS NULL OR old_post.version IS DISTINCT FROM p_version THEN RAISE EXCEPTION 'Post changed. Reload before saving.'; END IF;
   IF old_post.reconciliation_required THEN RAISE EXCEPTION 'Reconcile the provider outcome before editing.'; END IF;
   IF old_post.provider_processing_started_at IS NOT NULL OR (old_post.status='failed' AND (old_post.retryable OR old_post.next_attempt_at IS NOT NULL OR old_post.external_id IS NOT NULL)) THEN RAISE EXCEPTION 'A retry or provider reconciliation is pending. This post cannot be edited.'; END IF;
   IF old_post.status IN ('due','processing','provider_processing','sent','skipped','cancelled') THEN RAISE EXCEPTION 'This post can no longer be edited.'; END IF;
 END IF;
 IF length(btrim(COALESCE(p_title,''))) NOT BETWEEN 1 AND 120 THEN RAISE EXCEPTION 'A title is required (up to 120 characters).'; END IF;
 IF p_media_urls IS NULL OR p_media_alt_texts IS NULL OR cardinality(p_media_urls)<>cardinality(p_media_alt_texts)
   OR EXISTS(SELECT 1 FROM unnest(p_media_urls) u WHERE u IS NULL OR u !~ '^https://') THEN RAISE EXCEPTION 'Invalid media selection.'; END IF;
 -- Retained compatibility columns are not published; new saves must not accumulate hidden values.
 IF p_channel IN ('instagram_story','whatsapp') THEN p_hashtags:='{}'; END IF;
 IF p_channel='instagram_story' THEN p_caption:=''; END IF;
 IF p_channel<>'instagram_feed' THEN
   p_media_alt_texts:=ARRAY(SELECT ''::text FROM unnest(p_media_urls));
 END IF;
 IF p_channel='whatsapp' AND EXISTS(SELECT 1 FROM unnest(p_media_urls) u
   WHERE u !~ '^https://[^/]+/storage/v1/object/public/event-posters/public/.+\.[jJ][pP][eE]?[gG]$') THEN
   RAISE EXCEPTION 'WhatsApp supports JPEG posters from event-posters/public only; videos are unsupported.';
 END IF;
 IF p_channel IN ('instagram_feed','instagram_reel') AND length(concat_ws(E'\n\n',NULLIF(btrim(p_caption),''),NULLIF((SELECT string_agg('#'||regexp_replace(t,'^#',''),' ') FROM unnest(p_hashtags) t),'')))>2200 THEN
   RAISE EXCEPTION 'Caption and hashtags together must be 2,200 characters or fewer.';
 END IF;
 IF p_mode='scheduled' THEN
   IF NOT has_perm('social','publish') THEN RAISE EXCEPTION 'Permission denied: social.publish'; END IF;
   IF c.status<>'active' OR c.needs_review THEN RAISE EXCEPTION 'Activate and review the campaign before publishing.'; END IF;
   IF c.event_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM events WHERE id=c.event_id AND publication_status='published') THEN RAISE EXCEPTION 'Publish the linked event first.'; END IF;
   due_at:=social_slot_scheduled_at(p_scheduled_date,p_time_slot);
   IF due_at IS NULL OR due_at<=now() THEN RAISE EXCEPTION 'Choose a future date and time slot.'; END IF;
   IF c.event_id IS NOT NULL AND c.starts_on IS NOT NULL AND p_scheduled_date<c.starts_on THEN RAISE EXCEPTION 'The scheduled date is before the campaign start.'; END IF;
   v_platform:=CASE WHEN p_channel::text LIKE 'instagram_%' THEN 'instagram'::social_schedule_platform WHEN p_channel='whatsapp' THEN 'whatsapp'::social_schedule_platform ELSE 'tiktok'::social_schedule_platform END;
   PERFORM pg_advisory_xact_lock(hashtextextended('social-exact:'||v_platform::text,0));
   WHILE EXISTS(SELECT 1 FROM social_posts p WHERE p.id IS DISTINCT FROM p_id AND p.schedule_platform=v_platform
     AND p.status IN ('proposed','scheduled','due','processing','provider_processing','sent')
     AND COALESCE(p.scheduled_at,p.planned_at,social_slot_scheduled_at(p.scheduled_date,p.time_slot))=due_at) LOOP
     due_at:=due_at+interval '10 minutes'; p_time_slot:=NULL;
   END LOOP;
   p_scheduled_date:=(due_at AT TIME ZONE 'America/Toronto')::date;
   IF (p_channel<>'instagram_story' AND btrim(COALESCE(p_caption,''))='') OR (p_channel<>'whatsapp' AND cardinality(p_media_urls)=0) THEN RAISE EXCEPTION 'Caption and platform media are required.'; END IF;
   IF p_channel='instagram_feed' AND EXISTS(SELECT 1 FROM unnest(p_media_alt_texts) a WHERE btrim(COALESCE(a,''))='') THEN RAISE EXCEPTION 'Alt text is required for every Instagram image.'; END IF;

 END IF;
 proposed_at:=CASE WHEN p_mode='scheduled' THEN due_at ELSE COALESCE(social_slot_scheduled_at(p_scheduled_date,p_time_slot),old_post.planned_at,old_post.scheduled_at) END;
 INSERT INTO social_posts(id,campaign_id,title,caption,media_urls,media_alt_texts,hashtags,
   channel,schedule_platform,scheduled_date,time_slot,scheduled_at,planned_at,status,created_by,assigned_to,publication_consented_at,publication_consented_by,next_attempt_at)
 VALUES(COALESCE(p_id,gen_random_uuid()),c.id,p_title,COALESCE(p_caption,''),p_media_urls,p_media_alt_texts,COALESCE(p_hashtags,'{}'),
   p_channel,CASE WHEN p_channel::text LIKE 'instagram_%' THEN 'instagram'::social_schedule_platform WHEN p_channel='whatsapp' THEN 'whatsapp'::social_schedule_platform ELSE 'tiktok'::social_schedule_platform END,
   p_scheduled_date,p_time_slot,due_at,proposed_at,p_mode::social_post_status,auth.uid(),c.default_assigned_to,
   CASE WHEN p_mode='scheduled' THEN now() END,CASE WHEN p_mode='scheduled' THEN auth.uid() END,due_at)
 ON CONFLICT(id) DO UPDATE SET title=EXCLUDED.title,caption=EXCLUDED.caption,media_urls=EXCLUDED.media_urls,media_alt_texts=EXCLUDED.media_alt_texts,
   hashtags=EXCLUDED.hashtags,channel=EXCLUDED.channel,schedule_platform=EXCLUDED.schedule_platform,
   scheduled_date=EXCLUDED.scheduled_date,time_slot=EXCLUDED.time_slot,scheduled_at=EXCLUDED.scheduled_at,planned_at=EXCLUDED.planned_at,status=EXCLUDED.status,
   plan_origin=CASE WHEN social_posts.source_schedule_id IS NULL THEN 'manual' ELSE 'customized' END,
   publication_consented_at=EXCLUDED.publication_consented_at,publication_consented_by=EXCLUDED.publication_consented_by,next_attempt_at=EXCLUDED.next_attempt_at,
   attempt_count=0,retryable=true,provider_error=NULL,external_id=NULL,provider_processing_started_at=NULL,
   needs_review=CASE WHEN p_mode='scheduled' THEN false ELSE social_posts.needs_review END,
   review_reason=CASE WHEN p_mode='scheduled' THEN NULL ELSE social_posts.review_reason END,version=social_posts.version+1,updated_at=now()
 RETURNING * INTO result;
 RETURN result;
END $$;

COMMIT;
