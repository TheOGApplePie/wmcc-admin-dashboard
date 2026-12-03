BEGIN;
-- The unfiltered calendar includes cancelled and archived history as well.
DROP INDEX public.social_posts_calendar_exact_order_idx;
CREATE INDEX social_posts_calendar_exact_order_idx ON public.social_posts(scheduled_date,display_at,id);
CREATE INDEX event_schedules_calendar_start_idx ON public.event_schedules(start_at,id) WHERE cancelled=false;
COMMIT;
