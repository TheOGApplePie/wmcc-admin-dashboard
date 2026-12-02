-- Enforce completeness when publishing and prevent later regressions. Existing
-- published rows are not rewritten or validated until their required fields change.
BEGIN;
CREATE FUNCTION public.check_event_publication() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
  IF NEW.publication_status <> 'published' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND OLD.publication_status = 'published'
    AND ROW(NEW.title,NEW.description,NEW.location,NEW.navigation_slug,NEW.poster_url,NEW.poster_alt)
      IS NOT DISTINCT FROM ROW(OLD.title,OLD.description,OLD.location,OLD.navigation_slug,OLD.poster_url,OLD.poster_alt)
  THEN RETURN NEW; END IF;
  IF (TG_OP='INSERT' OR OLD.publication_status IS DISTINCT FROM 'published')
     AND auth.uid() IS NOT NULL AND (public.has_perm('events','edit') IS NOT TRUE OR public.has_perm('events','publish') IS NOT TRUE) THEN
    RAISE EXCEPTION 'Permission denied: events.edit and events.publish are required.';
  END IF;
  IF length(btrim(COALESCE(NEW.title,''))) NOT BETWEEN 3 AND 50
    OR length(btrim(COALESCE(NEW.description,''))) NOT BETWEEN 20 AND 1500
    OR length(btrim(COALESCE(NEW.location,''))) NOT BETWEEN 1 AND 100
    OR length(COALESCE(NEW.navigation_slug,'')) NOT BETWEEN 1 AND 100
    OR NEW.navigation_slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$'
    OR COALESCE(NEW.poster_url,'') !~ '^https://'
    OR length(btrim(COALESCE(NEW.poster_alt,''))) NOT BETWEEN 1 AND 100
  THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Complete the title, description, location, public URL, poster and poster description before publishing.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.event_schedules s WHERE s.event_id=NEW.id AND NOT s.cancelled) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Add a schedule before publishing this event.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER event_publication_integrity BEFORE INSERT OR UPDATE OF publication_status,title,description,location,navigation_slug,poster_url,poster_alt
ON public.events FOR EACH ROW EXECUTE FUNCTION public.check_event_publication();

CREATE FUNCTION public.protect_published_event_schedule() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE event_status text;
BEGIN
  IF TG_OP='UPDATE' AND NEW.event_id=OLD.event_id AND (OLD.cancelled OR NOT NEW.cancelled) THEN RETURN NEW; END IF;
  SELECT publication_status INTO event_status FROM public.events WHERE id=OLD.event_id FOR UPDATE;
  IF event_status='published' AND NOT OLD.cancelled AND NOT EXISTS (
    SELECT 1 FROM public.event_schedules s WHERE s.event_id=OLD.event_id AND s.id<>OLD.id AND NOT s.cancelled
  ) THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='A published event must retain at least one schedule.'; END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER event_schedule_publication_integrity BEFORE DELETE OR UPDATE OF cancelled,event_id
ON public.event_schedules FOR EACH ROW EXECUTE FUNCTION public.protect_published_event_schedule();
REVOKE ALL ON FUNCTION public.check_event_publication(), public.protect_published_event_schedule() FROM PUBLIC,anon,authenticated;
COMMIT;
