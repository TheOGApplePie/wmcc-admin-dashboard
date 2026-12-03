BEGIN;
-- Derived dates are synchronization state, not an administrator policy edit.
CREATE OR REPLACE FUNCTION public.social_campaign_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
  NEW.version:=OLD.version+1;
  IF ROW(NEW.event_id,NEW.default_channels) IS DISTINCT FROM ROW(OLD.event_id,OLD.default_channels)
     OR (NEW.needs_review AND (NOT OLD.needs_review OR ROW(NEW.current_event_snapshot,NEW.review_reason) IS DISTINCT FROM ROW(OLD.current_event_snapshot,OLD.review_reason))) THEN
    NEW.generated_through:=NULL; NEW.next_generation_at:=now();
    UPDATE social_posts SET status='draft',scheduled_at=NULL,next_attempt_at=NULL,
      publication_consented_at=NULL,publication_consented_by=NULL,needs_review=true,
      review_reason=COALESCE(NEW.review_reason,'Campaign settings changed.'),version=version+1,updated_at=now()
    WHERE campaign_id=NEW.id AND status IN ('draft','proposed','scheduled','due','failed');
  END IF;
  IF OLD.needs_review AND NOT NEW.needs_review AND NOT has_perm('social','publish') AND auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'Permission denied: social.publish';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.sync_social_event_boundary(p_campaign_id uuid,p_event_version integer,p_schedules jsonb,p_ends_at timestamptz,p_has_occurrences boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE c social_campaigns%ROWTYPE; e events%ROWTYPE; end_date date;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'Service role required.'; END IF;
  SELECT * INTO e FROM events WHERE id=(SELECT event_id FROM social_campaigns WHERE id=p_campaign_id) FOR SHARE;
  SELECT * INTO c FROM social_campaigns WHERE id=p_campaign_id FOR UPDATE;
  IF e.id IS NULL OR c.event_id IS DISTINCT FROM e.id OR e.version IS DISTINCT FROM p_event_version THEN RAISE EXCEPTION 'Event changed while calculating the boundary.'; END IF;
  PERFORM id FROM event_schedules WHERE event_id=e.id FOR SHARE;
  IF (SELECT COALESCE(jsonb_agg(jsonb_build_array(id,version,cancelled) ORDER BY id),'[]'::jsonb) FROM event_schedules WHERE event_id=e.id) IS DISTINCT FROM p_schedules THEN
    RAISE EXCEPTION 'Event schedules changed while calculating the boundary.';
  END IF;
  end_date:=(p_ends_at AT TIME ZONE 'America/Toronto')::date;
  IF NOT p_has_occurrences OR (end_date IS NOT NULL AND c.starts_on IS NOT NULL AND end_date<c.starts_on) THEN
    UPDATE social_campaigns SET needs_review=true,review_reason='The event has no eligible campaign occurrences.' WHERE id=c.id AND NOT needs_review;
    RETURN false;
  END IF;
  UPDATE social_campaigns SET derived_ends_at=p_ends_at,ends_on=end_date WHERE id=c.id
    AND ROW(derived_ends_at,ends_on) IS DISTINCT FROM ROW(p_ends_at,end_date);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.sync_social_event_boundary(uuid,integer,jsonb,timestamptz,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.sync_social_event_boundary(uuid,integer,jsonb,timestamptz,boolean) TO service_role;
COMMIT;
