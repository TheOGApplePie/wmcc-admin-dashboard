BEGIN;

-- Internal helper called only after the versioned defaults save succeeds in the same transaction.
CREATE FUNCTION public.apply_scheduled_social_default_images(p_actor uuid,p_campaign_id uuid,p_images jsonb)
RETURNS integer LANGUAGE plpgsql SET search_path=public AS $$
DECLARE
  keep_scheduled boolean := has_permission_for_user(p_actor,'social','publish') IS TRUE;
  affected integer;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' OR has_permission_for_user(p_actor,'social','edit') IS NOT TRUE THEN
    RAISE EXCEPTION 'Permission denied: social.edit';
  END IF;
  WITH updated AS (
    UPDATE social_posts p SET
      media_urls=ARRAY[i.url],
      media_alt_texts=ARRAY[CASE WHEN p.channel='instagram_feed' THEN i.alt_text ELSE '' END],
      status=CASE WHEN keep_scheduled THEN p.status ELSE 'draft' END,
      planned_at=CASE WHEN keep_scheduled THEN p.planned_at ELSE p.scheduled_at END,
      scheduled_at=CASE WHEN keep_scheduled THEN p.scheduled_at END,
      next_attempt_at=CASE WHEN keep_scheduled THEN p.next_attempt_at END,
      publication_consented_at=CASE WHEN keep_scheduled THEN p.publication_consented_at END,
      publication_consented_by=CASE WHEN keep_scheduled THEN p.publication_consented_by END,
      publisher_user_id=CASE WHEN keep_scheduled THEN p.publisher_user_id END,
      needs_review=NOT keep_scheduled,
      review_reason=CASE WHEN NOT keep_scheduled THEN 'Default image changed. Approve this post before publishing.' END
    FROM jsonb_to_recordset(p_images) i(channel social_post_channel,url text,alt_text text)
    WHERE p.campaign_id=p_campaign_id AND p.channel=i.channel
      AND p.post_kind='normal' AND p.status='scheduled' AND p.scheduled_at>clock_timestamp()
      AND p.publication_consented_at IS NOT NULL AND NOT p.needs_review
      AND NOT p.reconciliation_required AND p.provider_processing_started_at IS NULL AND p.external_id IS NULL
      AND (p.media_urls,p.media_alt_texts) IS DISTINCT FROM
        (ARRAY[i.url],ARRAY[CASE WHEN p.channel='instagram_feed' THEN i.alt_text ELSE '' END])
    RETURNING p.id
  )
  INSERT INTO audit_logs(user_id,entity_type,entity_id,action,detail)
  SELECT p_actor,'social_post',id::text,'apply_default_image',
    CASE WHEN keep_scheduled THEN 'Image updated and approved; original publisher and time retained'
      ELSE 'Image updated; post returned to draft for approval' END
  FROM updated;
  GET DIAGNOSTICS affected=ROW_COUNT;
  RETURN affected;
END $$;

CREATE FUNCTION public.save_social_campaign_settings_with_images(
 p_actor uuid,p_id uuid,p_version integer,p_fields jsonb,p_event_version integer,p_schedules jsonb,
 p_event_snapshot jsonb,p_ends_at timestamptz,p_has_occurrences boolean,p_images jsonb
) RETURNS integer LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
  PERFORM save_social_campaign_settings_v2(p_actor,p_id,p_version,p_fields,p_event_version,p_schedules,p_event_snapshot,p_ends_at,p_has_occurrences);
  RETURN apply_scheduled_social_default_images(p_actor,p_id,p_images);
END $$;

CREATE FUNCTION public.resolve_social_campaign_defaults_with_images(
 p_actor uuid,p_campaign_id uuid,p_version integer,p_defaults jsonb,p_event_version integer,p_images jsonb
) RETURNS integer LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
  PERFORM resolve_social_campaign_defaults(p_actor,p_campaign_id,p_version,true,p_defaults,p_event_version);
  RETURN apply_scheduled_social_default_images(p_actor,p_campaign_id,p_images);
END $$;

REVOKE ALL ON FUNCTION public.apply_scheduled_social_default_images(uuid,uuid,jsonb),
 public.save_social_campaign_settings_with_images(uuid,uuid,integer,jsonb,integer,jsonb,jsonb,timestamptz,boolean,jsonb),
 public.resolve_social_campaign_defaults_with_images(uuid,uuid,integer,jsonb,integer,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.apply_scheduled_social_default_images(uuid,uuid,jsonb),
 public.save_social_campaign_settings_with_images(uuid,uuid,integer,jsonb,integer,jsonb,jsonb,timestamptz,boolean,jsonb),
 public.resolve_social_campaign_defaults_with_images(uuid,uuid,integer,jsonb,integer,jsonb) TO service_role;
COMMIT;
