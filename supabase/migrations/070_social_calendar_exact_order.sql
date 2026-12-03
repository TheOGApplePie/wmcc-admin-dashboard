BEGIN;
ALTER TABLE public.social_posts ADD COLUMN display_at timestamptz
  GENERATED ALWAYS AS (COALESCE(scheduled_at,planned_at,public.social_slot_scheduled_at(scheduled_date,time_slot))) STORED;
CREATE INDEX social_posts_calendar_exact_order_idx ON public.social_posts(scheduled_date,display_at,id) WHERE status<>'cancelled';
CREATE FUNCTION public.preserve_social_planned_time() RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
 IF NEW.status='draft' AND NEW.planned_at IS NULL AND OLD.scheduled_at IS NOT NULL THEN NEW.planned_at:=OLD.scheduled_at; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER a_social_post_preserve_planned BEFORE UPDATE ON public.social_posts FOR EACH ROW EXECUTE FUNCTION public.preserve_social_planned_time();
COMMIT;
